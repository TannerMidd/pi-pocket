import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
    createProvider,
    type ClassifierAnswer,
    type ClassifierResult,
} from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { defang } from "../src/server/fence.ts";
import { createHandler } from "../src/server/http.ts";
import type { Client } from "../src/server/room.ts";
import {
    type App,
    cleanUp,
    fakeTab,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";

const model = "faux-jev/jev-test";
const seen: Record<string, unknown>[] = [];
let verdict: ClassifierAnswer = choice("needs_input", 1);

function choice(value: string, confidence: number): ClassifierAnswer {
    return { type: "choice", choice: value, confidence, probabilities: { [value]: confidence } };
}

let fail = false;
let app: App;

function register(
    app: App,
    answer: (state: Record<string, unknown>) => ClassifierAnswer | undefined,
) {
    app.models.registerNativeProvider(
        createProvider({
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
                    contextWindow: 64_000,
                },
            ],
            classifiers: {
                "typesafe-system-one": {
                    async classify(_model, input): Promise<ClassifierResult> {
                        const outcome = answer(input.state as Record<string, unknown>);

                        return {
                            api: "typesafe-system-one",
                            provider: "faux-jev",
                            model: "jev-test",
                            answers: outcome ? { outcome } : {},
                            stopReason: outcome ? "stop" : "error",
                            timestamp: Date.now(),
                        };
                    },
                },
            },
        }),
    );
}

before(async () => {
    app = await openApp(scriptedModel());
    register(app, (state) => {
        seen.push(state);

        return fail ? undefined : verdict;
    });
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("only a chosen classifier labels a notification; failures preserve the plain result", async () => {
    const id = await newSession(app);
    const tab = fakeTab(undefined, owner(app));
    const client: Client = { ...tab.client, embedder: "embedder-notify" };
    const sent = () =>
        tab.events.filter((event) => event.event === "embedder-notify").map((event) => event.data);

    await app.attach(client);

    try {
        await app.setExtensionEnabled(owner(app), "run-outcomes.ts", true);
        await app.setExtensionSettings(owner(app), "run-outcomes", { classifyModel: "" });
        await say(app, id, "first answer");
        await until(() => sent().length === 1, "plain completion notification");
        assert.match(String(sent()[0]?.title), /^Pi finished · /);
        assert.equal(seen.length, 0);

        await app.setClassifierModel(owner(app), model);
        await say(app, id, "second answer");
        await until(() => sent().length === 2, "classified completion notification");
        assert.match(String(sent()[1]?.title), /^Needs input · /);
        assert.equal(sent()[1]?.body, "echo: second answer");
        assert.equal(sent()[1]?.urgency, "normal");
        assert.deepEqual(seen, [{ answer: "echo: second answer" }]);

        await app.setClassifierModel(owner(app), null);
        await app.setExtensionSettings(owner(app), "run-outcomes", { classifyModel: model });
        fail = true;
        await say(app, id, "third answer");
        await until(() => sent().length === 3, "completion notification after classifier failure");
        assert.match(String(sent()[2]?.title), /^Pi finished · /);
        assert.deepEqual(seen.at(-1), { answer: "echo: third answer" });
    } finally {
        fail = false;
        app.detach(client);
    }
});

test("a PiP follow report includes the label outside the original answer's fence", async () => {
    const id = await newSession(app);
    const pip = await app.pip.ensure(owner(app));

    await app.pip.read(pip, Number(id));
    const { requestId } = await app.pip.send(
        pip,
        Number(id),
        "Can you choose a target?",
        false,
        "send-outcome",
    );

    await app.pip.follow(pip, Number(id), requestId, "follow-outcome");
    await until(
        async () =>
            (await app.transcripts.allEntries(pip, true)).some(
                (entry) =>
                    entry.kind === "user" &&
                    entry.text.includes("</session-output>\nReported outcome: Needs input."),
            ),
        "labeled PiP report",
    );
    assert.match(String(seen.at(-1)?.answer), /Can you choose a target\?/);
});

test("a shared answer gets one verdict, hidden values are redacted, and uncertain labels are ignored", async () => {
    const id = await newSession(app);
    const unhide = app.hidden.add({
        value: "secret-ticket-123",
        label: "ticket",
        conversationId: Number(id),
    });
    const text = "This task is blocked by secret-ticket-123";

    verdict = choice("blocked", 0.8);
    await app.classifyRunOutcome(id, 77, `${"A".repeat(6_000)} Which target?`);
    const sent = String(seen.at(-1)?.answer);

    assert.ok(sent.startsWith("AAAA") && sent.endsWith("Which target?") && sent.length < 4_200);
    const before = seen.length;

    try {
        assert.deepEqual(
            await Promise.all([
                app.classifyRunOutcome(id, 1, text),
                app.classifyRunOutcome(id, 1, text),
            ]),
            ["Blocked", "Blocked"],
        );
        assert.equal(seen.length, before + 1);
        assert.ok(!String(seen.at(-1)?.answer).includes("secret-ticket-123"));

        verdict = choice("completed", 0.5);
        assert.equal(await app.classifyRunOutcome(id, 2, "Done"), undefined);
        verdict = choice("verdict-with-private-text-456", 1);
        assert.equal(await app.classifyRunOutcome(id, 3, "Done"), undefined);
    } finally {
        unhide();
    }
});

test("only the owner can configure a shared classifier and see sanitized Hub activity", async () => {
    const row = app.providers.list(true).find((provider) => provider.id === "faux-jev");

    assert.equal(row?.classifiers, 1);
    assert.equal(row?.models, 0, "chat models are counted on their own");
    await until(() => app.models.hasConfiguredAuth("faux-jev"), "the provider's key is known");
    assert.ok(app.classifierModels(owner(app)).some((each) => each.spec === model));
    await assert.rejects(app.setClassifierModel(owner(app), "faux-jev/nope"), /classifier model/);
    const guest = app.config.addUser("classifier-guest", "guest").user;

    await assert.rejects(app.setClassifierModel(guest, null), /Only the owner/);
    assert.throws(() => app.classifierModels(guest), /Only the owner/);

    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const read = (token: string) =>
        fetch(`http://127.0.0.1:${port}/api/x/classifier-hub/activity`, {
            headers: { "X-Pocket": "1", authorization: `Bearer ${token}` },
        });

    try {
        const response = await read(app.config.ownerToken);

        assert.equal(response.status, 200);
        const activity = (await response.json()) as {
            classifierModel: string | null;
            recent: { verdicts: string[] }[];
            totals: { source: string; failed: number }[];
        };

        assert.ok(activity.recent.some((item) => item.verdicts.includes("needs_input")));
        assert.equal(activity.totals.find((row) => row.source === "run-outcomes")?.failed, 1);
        assert.doesNotMatch(
            JSON.stringify(activity),
            /Can you choose|second answer|secret-ticket-123|verdict-with-private-text-456/,
        );

        assert.equal(activity.classifierModel, null);
        await app.setClassifierModel(owner(app), model);
        assert.equal(
            ((await (await read(app.config.ownerToken)).json()) as { classifierModel: string })
                .classifierModel,
            model,
        );

        for (const role of ["guest", "viewer"] as const) {
            const added = app.config.addUser(role, role);

            assert.equal((await read(added.token)).status, 404);
            assert.ok(
                !app.webs.clients(added.user).some((client) => client.module === "classifier-hub"),
            );
        }
    } finally {
        await app.setClassifierModel(owner(app), null);
        server.closeAllConnections();
        server.close();
    }
});

const parentCases = [
    ["linked", "enabled"],
    ["linked", "failure"],
    ["subagent", "enabled"],
] as const;

for (const [path, mode] of parentCases) {
    test(`${path} parent report: ${mode}, original answer and one delivery`, async () => {
        const answer =
            "Choose the required branch: release or main?\nOriginal answer stays intact.";
        const local = await openApp(
            scriptedModel((request) => {
                const { text } = lastText(request as never);

                if (text.includes("SPAWN_WORKER") && !text.includes("[subagent")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("subagent", {
                                action: "spawn",
                                name: "worker",
                                message: "CHILD_TASK",
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                return fauxAssistantMessage([
                    fauxText(text.includes("CHILD_TASK") ? answer : "Parent ready."),
                ]);
            }),
            join(root, `${path}-${mode}`),
        );
        const answersSeen: string[] = [];

        register(local, (state) => {
            answersSeen.push(String(state.answer));

            if (mode === "failure") {
                throw new Error("scripted classifier failure");
            }

            return choice("needs_input", 1);
        });

        try {
            await local.setExtensionEnabled(owner(local), "run-outcomes.ts", true);
            await local.setExtensionSettings(owner(local), "run-outcomes", {
                classifyModel: model,
            });

            const parent = await newSession(local);

            await say(local, parent, "Ready");
            let child;

            if (path === "linked") {
                child = (
                    await local.linkedSessions.start(parent, { message: "CHILD_TASK" }, "worker")
                ).session;
            } else {
                await loadTools(local, parent, "subagent");
                await say(local, parent, "SPAWN_WORKER");
                await until(
                    () => local.subagents().some((agent) => agent.name === "worker"),
                    "child created",
                );
                child = local.subagents().find((agent) => agent.name === "worker")!.conversationId;
            }

            const reports = async () =>
                (await local.transcripts.allEntries(parent, true)).filter(
                    (entry) =>
                        entry.kind === "user" &&
                        (path === "linked"
                            ? /Linked session \S+ (finished its run|failed|was stopped)/.test(
                                  entry.text,
                              )
                            : /\[subagent worker (answered, no reply needed|failed:|stopped:)/.test(
                                  entry.text,
                              )),
                );

            await until(async () => (await reports()).length === 1, "parent report", 15000);
            await until(() => !local.isBusy(parent), "parent finished");
            const report = (await reports())[0]!;

            assert.equal(report.kind, "user");
            const text = report.text;

            assert.ok(
                text.includes(path === "linked" ? defang(answer) : answer),
                "full original answer",
            );

            if (mode === "enabled") {
                assert.match(text, /Reported outcome.*not proof of success.*Needs input/);
                const childAnswer = (await local.transcripts.allEntries(child, true)).findLast(
                    (entry) => entry.kind === "assistant",
                );

                assert.ok(childAnswer);
                assert.equal(
                    await local.classifyRunOutcome(child, childAnswer.id, answer),
                    "Needs input",
                );
                assert.equal(
                    answersSeen.filter((each) => each === answer).length,
                    1,
                    "same child answer shares its verdict across surfaces",
                );
            } else {
                assert.ok(!text.includes("Reported outcome"));
            }

            assert.equal((await reports()).length, 1);
        } finally {
            await local.close();
        }
    });
}
