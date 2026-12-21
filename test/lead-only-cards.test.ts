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
const app = await openApp(
    scriptedModel((request) => {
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
    }),
);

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
        system().sections?.["agent-teams"] ?? "",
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

test("a linked sandbox reports questions, but a standalone sandbox keeps its cards", async () => {
    const remove = app.registerWorkspaceProvider("sandbox", {
        isolated: true,
        env: () => new NodeExecutionEnv({ cwd: work }),
        resolveCwd: async (cwd) => cwd,
    });

    try {
        const standalone = await newSession(app, "sandbox://alone/workspace");

        await say(app, standalone, "probe");
        assert.ok(tools().includes("ask"));
        const { worker } = await start("sandbox://linked/workspace");

        assert.equal(app.linkedSessions.role(worker), "isolated");
        assert.match(await call(worker, "ask", ask), /blocked: Report questions/);
        noCards();
        assert.match(system().sections?.["agent-teams"] ?? "", /final report/);
    } finally {
        remove();
    }
});
