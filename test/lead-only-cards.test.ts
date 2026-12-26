import {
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
import { after, test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import type { ConversationId } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { SubagentsDoc, SurfacesDoc } from "../src/server/docs.ts";
import { SurfaceActed } from "../src/server/surfaces/signal.ts";

const ask = {
    questions: [
        {
            header: "Color",
            question: "Which color?",
            options: [{ label: "Red" }, { label: "Blue" }],
        },
    ],
};
const show = { action: "show", title: "Color", components: [{ type: "Text", text: "Red" }] };
let wire: readonly Message[] = [];
let result = "";
let pending: ReturnType<typeof fauxToolCall> | undefined;
let beforeCall: (() => void) | undefined;
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);

    if (role === "user" && (text === "probe" || text === "helper probe")) {
        wire = request.messages;
        const tool = text === "helper probe" ? fauxToolCall("ui", show) : pending;

        pending = undefined;
        beforeCall?.();
        beforeCall = undefined;

        if (tool) {
            return fauxAssistantMessage([tool], { stopReason: "toolUse" });
        }
    }

    if (role === "toolResult") {
        result = text;
    }

    return fauxAssistantMessage([
        fauxText(text.includes("worker task") ? "Need a color decision" : "done"),
    ]);
});
let app = await openApp(model);

await app.setExtensionEnabled(owner(app), "tool-search.ts", true);

after(async () => {
    await app.close();
    cleanUp();
});

const settings = (change: Record<string, boolean>) =>
    app.setExtensionSettings(owner(app), "agent-teams", change);
const system = () => getCurrentSystemMessage(wire)!;
const tools = () => system().toolsAdded?.map((tool) => tool.name) ?? [];

const call = async (id: ConversationId, name: string, args: Parameters<typeof fauxToolCall>[1]) => {
    pending = fauxToolCall(name, args);
    result = "";
    await say(app, id, "probe");

    return result;
};

const start = async (cwd?: string) => {
    const lead = await newSession(app);

    await app.commands.configure(lead, owner(app), {
        model: { provider: "faux", modelId: "faux-native" },
    });
    await say(app, lead, "probe");
    const { session: worker } = await app.linkedSessions.start(
        lead,
        { message: "worker task", ...(cwd && { cwd }) },
        crypto.randomUUID(),
    );

    await until(
        async () =>
            (await modelTexts(app, lead)).some((line) => line.includes("Need a color decision")),
        "the worker's report to reach the lead",
    );

    // Keep later worker reports from steering the scripted lead between a call and its result.
    await app.linkedSessions.reports(lead, { take: false }, "pause-reports");

    return { lead, worker };
};

function noCards() {
    const sections = system().sections;

    assert.equal(sections?.ask, undefined);
    assert.equal(sections?.surfaces, undefined);
    assert.doesNotMatch(sections?.deferred_tools ?? "", /- ui:/);
    assert.ok(
        !wire.some(
            (m) => m.role === "system" && m.toolsAdded?.some((t) => ["ask", "ui"].includes(t.name)),
        ),
    );
}

test("lead-only cards are on by default: workers cannot discover or run either tool", async () => {
    const { worker } = await start();

    assert.doesNotMatch(await call(worker, "tool_search", { query: "ui" }), /Loaded ui|^- ui:/m);
    noCards();
    assert.match(
        system().sections?.worker_cards ?? "",
        /Report questions and blockers to your lead/,
    );
    assert.ok(tools().includes("team") && tools().includes("bash"));
    await loadTools(app, worker, "ui");
    assert.match(await call(worker, "ask", ask), /blocked: Report questions/);
    assert.match(await call(worker, "ui", show), /blocked: Report questions/);
    noCards();

    for (const mode of ["on", "only"]) {
        app.setExtensionSettings(owner(app), "codemode", { mode });
        const script = (code: string) => call(worker, "codemode", { code });

        assert.doesNotMatch(await script("return ALL_TOOLS"), /\b(ask|ui)\b/);

        for (const name of ["ask", "ui"]) {
            assert.match(await script(`return await tools.${name}({})`), /does not exist/);
        }

        noCards();
    }

    app.setExtensionSettings(owner(app), "codemode", { mode: "on" });
    assert.equal(app.approvals.all().length, 0);
    assert.deepEqual((await app.harness.snapshot(SurfacesDoc, worker, context))?.items ?? {}, {});
});

test("strict leads can ask and show; strict mode overrides the opt-out even for a queued call", async () => {
    settings({ leadOnlyCards: false });
    const { lead, worker } = await start();

    assert.match(await call(worker, "tool_search", { query: "ui" }), /Loaded ui/);
    assert.match(await call(worker, "ui", show), /Surface s1 shown/);
    assert.ok(tools().includes("ask"));
    assert.match(system().sections?.["agent-teams"] ?? "", /ask the person with ask/);
    // Change the setting after the model sees the tools, before Durable dispatches its call.
    beforeCall = () => settings({ strictDelegation: true });
    assert.match(await call(worker, "ui", show), /blocked: Report questions/);
    assert.match(await call(worker, "ask", ask), /blocked: Report questions/);
    noCards();
    assert.doesNotMatch(JSON.stringify(wire), /ask the person with ask/);
    assert.match(await call(lead, "tool_search", { query: "ui" }), /Loaded ui/);
    assert.match(await call(lead, "ui", show), /Surface s1 shown/);
    const run = call(lead, "ask", ask);

    await until(() => app.approvals.forConversation(lead).length === 1, "the lead's question");
    const [card] = app.approvals.forConversation(lead);

    await app.answerApproval(card!.id, true, owner(app), { q1: "Red" });
    assert.match(await run, /Color: Red/);
    settings({ strictDelegation: false });
    assert.match(await call(worker, "ui", show), /Surface s2 shown/);
    settings({ leadOnlyCards: true });
});

test("a worker cannot give its helper a card tool", async () => {
    const { worker } = await start();
    const spawn = { action: "spawn", name: "helper", message: "helper probe" };

    await loadTools(app, worker, "subagent", "ui");

    for (const name of ["ask", "ui"]) {
        assert.match(await call(worker, "subagent", { ...spawn, tools: [name] }), /Unknown tool/);
    }

    await call(worker, "subagent", spawn);
    const helper = (await app.harness.snapshot(SubagentsDoc, worker, context))!.agents.helper!
        .conversationId;

    await until(
        async () => (await modelTexts(app, helper)).some((line) => line.includes("not available")),
        "the helper's rejected card",
    );
    noCards();
    assert.deepEqual((await app.harness.snapshot(SurfacesDoc, helper, context))?.items ?? {}, {});
});

test("a policy change after beforeTool blocks execution of a committed intent", async () => {
    settings({ leadOnlyCards: false });
    const { worker } = await start();

    await loadTools(app, worker, "ui");

    for (const [name, args] of [
        ["ui", show],
        ["ask", ask],
    ] as const) {
        settings({ leadOnlyCards: false });
        let switched = false;
        const observation = app.harness.observeCommits({
            advance: ({ changes }) => {
                for (const change of changes) {
                    if (change.type !== "task" || change.value.conversationId !== worker) {
                        continue;
                    }

                    const intent = change.value.state.checkpoint as { phase?: string } | undefined;

                    if (!switched && intent?.phase === "execute") {
                        switched = true;
                        settings({ leadOnlyCards: true });
                    }
                }
            },
            end: () => {},
        });

        try {
            assert.match(await call(worker, name, args), /Report questions and blockers/);
            assert.equal(switched, true);
        } finally {
            observation.detach();
        }
    }

    assert.equal(app.approvals.all().length, 0);
    assert.deepEqual((await app.harness.snapshot(SurfacesDoc, worker, context))?.items ?? {}, {});
});

test("an existing question survives policy changes and a restart, but a new one is blocked", async () => {
    settings({ leadOnlyCards: false });
    const { worker } = await start();

    pending = fauxToolCall("ask", ask);
    await app.commands.submit(worker, owner(app), {
        text: "probe",
        requestId: crypto.randomUUID(),
    });
    const cards = () => app.approvals.forConversation(worker);

    await until(() => cards().length === 1, "the worker's question");
    const id = cards()[0]!.id;

    for (const leadOnlyCards of [true, false, true]) {
        settings({ leadOnlyCards });
        assert.deepEqual(
            cards().map((card) => card.id),
            [id],
        );
    }

    await app.close();
    app = await openApp(model);
    await app.setExtensionEnabled(owner(app), "tool-search.ts", true);
    await until(() => cards().length === 1, "the restored question");
    assert.equal(cards()[0]!.id, id);
    await app.answerApproval(id, true, owner(app), { q1: "Red" });
    await until(
        async () => (await modelTexts(app, worker)).some((line) => line.includes("Color: Red")),
        "the original answer",
    );
    assert.match(await call(worker, "ask", ask), /blocked: Report questions/);
});

test("a worker can finish a parked ui wait after lead-only cards turns on, but cannot show a new card", async () => {
    settings({ leadOnlyCards: false });
    const { worker } = await start();

    await loadTools(app, worker, "ui");
    const run = call(worker, "ui", {
        ...show,
        wait: true,
        components: [{ type: "Button", label: "Red", action: { event: { name: "red" } } }],
    });
    const cards = async () =>
        (await app.harness.snapshot(SurfacesDoc, worker, context))?.items ?? {};

    await until(async () => {
        const wait = (await cards()).s1?.wait;

        return (
            wait !== undefined &&
            (await app.harness.commit((tx) => tx.task(wait.taskId as never), context))?.state
                .status === "sleeping"
        );
    }, "the worker's ui task to park");
    const wait = (await cards()).s1!.wait!;

    settings({ leadOnlyCards: true });
    const delivered = await app.harness.commit(
        (tx) =>
            tx.signal(wait.taskId as never, SurfaceActed, wait.key, {
                name: "red",
                by: owner(app).name,
                at: Date.now(),
                values: {},
            }),
        context,
    );

    assert.equal(delivered, "delivered");
    assert.match(await run, /<surface-values surface="s1" action="red"/);
    assert.match(await call(worker, "ui", show), /blocked: Report questions/);
    assert.deepEqual(Object.keys(await cards()), ["s1"]);
});

test("linked sandboxes and existing workers still report to the lead with Agent Teams off", async () => {
    settings({ leadOnlyCards: false });
    const { worker: existing } = await start();

    await say(app, existing, "probe");
    assert.ok(tools().includes("ask"));
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", false);
    assert.equal(app.webs.serviceOf("agent-teams"), undefined);
    assert.match(await call(existing, "ask", ask), /blocked: Report questions/);
    noCards();
    assert.doesNotMatch(JSON.stringify(wire), /ask the person with ask/);
    assert.doesNotMatch(await call(existing, "tool_search", { query: "ui" }), /Loaded ui|^- ui:/m);
    assert.match(
        await call(existing, "codemode", { code: "return await tools.ask({})" }),
        /does not exist/,
    );

    // Use the same linkedSessions.start path as Gondolin with an isolated in-process provider.
    const remove = app.registerWorkspaceProvider("gondolin", {
        isolated: true,
        env: () => new NodeExecutionEnv({ cwd: work }),
        resolveCwd: async (cwd) => cwd,
    });

    try {
        const standalone = await newSession(app, "gondolin://sb-alone/workspace");

        await say(app, standalone, "probe");
        assert.ok(tools().includes("ask"));
        const { worker } = await start("gondolin://sb-linked/workspace");

        assert.equal(app.linkedSessions.role(worker), "isolated");
        assert.match(await call(worker, "ask", ask), /blocked: Report questions/);
        noCards();
        assert.match(system().sections?.worker_cards ?? "", /final report/);
        await loadTools(app, worker, "ui");
        assert.match(await call(worker, "ui", show), /blocked: Report questions/);
        assert.equal(app.approvals.all().length, 0);
    } finally {
        remove();
    }
});
