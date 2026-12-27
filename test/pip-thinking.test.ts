// The thinking level of a session PiP starts: the one its person named, lowered to one the model has, and said with the
// model in the tool's result.
import {
    type App,
    cleanUp,
    lastText,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";

/** What the last tool call of PiP answered. */
let result = "";

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        result = text;

        return fauxAssistantMessage([fauxText("done")]);
    }

    if (text.startsWith("call ")) {
        return fauxAssistantMessage(
            [fauxToolCall("session_start", JSON.parse(text.slice(5)) as Record<string, string>)],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText("ok")]);
};

const model = scriptedModel(route);

// faux-native thinks up to xhigh. faux-2 has max but no xhigh, so lowering xhigh gives high.
Object.assign(model.getModel("faux-native")!, {
    reasoning: true,
    thinkingLevelMap: { xhigh: "xhigh" },
});
Object.assign(model.getModel("faux-2")!, { reasoning: true, thinkingLevelMap: { max: "max" } });

let app: App;

before(async () => {
    app = await openApp(model, join(root, "pip-thinking-data"));
});

after(async () => {
    await app?.close();
    cleanUp();
});

/** Have PiP call session_start, with new sessions starting on `defaultModel` at low. Returns what was made. */
async function start(args: Record<string, string>, defaultModel = "faux-native") {
    const pip = await app.pip.ensure(owner(app));

    await app.commands.configure(pip, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    app.config.lastModel = { provider: "faux", modelId: defaultModel, thinkingLevel: "low" };

    const before = new Set(app.sessions().map((session) => session.id));

    result = "";
    await say(app, pip, `call ${JSON.stringify({ folder: work, ...args })}`);

    const made = app.sessions().filter((session) => !before.has(session.id));
    const agent =
        made[0] === undefined
            ? undefined
            : await app.agentState(made[0].id as unknown as ConversationId);

    return { made: made.length, agent, result };
}

test("session_start gives the new session the level asked for", async () => {
    const onDefault = await start({ thinking: "xhigh" });

    assert.equal(onDefault.agent?.thinkingLevel, "xhigh");
    assert.match(onDefault.result, /faux\/faux-native with thinking xhigh/);

    const onNamed = await start({ thinking: "xhigh", model: "faux/faux-native" }, "faux-1");

    assert.equal(onNamed.agent?.model?.modelId, "faux-native");
    assert.equal(onNamed.agent?.thinkingLevel, "xhigh");
    assert.match(onNamed.result, /faux\/faux-native with thinking xhigh/);
});

test("session_start lowers a level the model lacks, and says so", async () => {
    const onDefault = await start({ thinking: "xhigh" }, "faux-2");

    assert.equal(onDefault.agent?.thinkingLevel, "high");
    assert.match(onDefault.result, /faux\/faux-2 with thinking high/);

    const onNamed = await start({ thinking: "xhigh", model: "faux/faux-2" });

    assert.equal(onNamed.agent?.thinkingLevel, "high");
    assert.match(onNamed.result, /faux\/faux-2 with thinking high/);
});

test("session_start refuses an unknown level, and starts nothing", async () => {
    const refused = await start({ thinking: "ultra" });

    assert.equal(refused.made, 0);
    assert.match(
        refused.result,
        /Thinking must be one of: off, minimal, low, medium, high, xhigh, max\./,
    );
});

test("session_start without a level keeps the default, and says it", async () => {
    const plain = await start({});

    assert.equal(plain.agent?.thinkingLevel, "low");
    assert.match(plain.result, /faux\/faux-native with thinking low/);
});
