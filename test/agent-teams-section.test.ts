// Agent Teams' prompt section lists the owner's models for linked sessions as the subagent section does
// (`extensions/agent-teams.ts`): with each model's facts, and why Pi may not use one now (`host.modelProblem`).
import { cleanUp } from "./helpers.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import createAgentTeams from "../src/server/extensions/agent-teams.ts";
import type { PocketHost } from "../src/server/host.ts";

after(cleanUp);

/** The agent-teams section as a session on `own` sees it, with no subagent tool to list the models first. */
async function sectionFor(host: Partial<PocketHost>, own = { provider: "a", modelId: "mine" }) {
    const extension = createAgentTeams({
        linkedSessions: {},
        text: {},
        thinkingLevels: ["off", "low", "high"],
        ...host,
    } as unknown as PocketHost);
    const [section] = (Array.isArray(extension) ? extension[0] : extension).sections ?? [];

    assert.ok(section !== undefined, "the module has its section");

    return String(
        await section.render({ agent: { model: own, tools: [], callable: [] } } as never),
    );
}

test("a listed model that Pi may not use now says why, as in the subagent section", async () => {
    const asked: [string, boolean | undefined][] = [];
    const text = await sectionFor({
        subagentModels: () => ["a/mine", "b/expired"],
        modelInfo: () => undefined,
        modelProblem: async (ref, fresh) => {
            asked.push([`${ref.provider}/${ref.modelId}`, fresh]);

            return ref.provider === "b" ? "its sign-in expired" : undefined;
        },
    });

    assert.match(text, /^- a\/mine: your model$/m);
    assert.match(text, /^- b\/expired: not now: its sign-in expired$/m);
    // The cached answer, as the subagent section asks: a prompt does not wait on a provider.
    assert.deepEqual(asked.sort(), [
        ["a/mine", false],
        ["b/expired", false],
    ]);
});

test("a server with no model check lists the models without one", async () => {
    const text = await sectionFor({ subagentModels: () => ["a/mine", "b/other"] });

    assert.match(text, /^- a\/mine: your model$/m);
    assert.match(text, /^- b\/other$/m);
});

test("a session leads by default: it answers first and hands long work to linked sessions", async () => {
    const text = await sectionFor({});

    assert.match(text, /^You lead,/m);
    assert.match(text, /Answer first/);
    assert.match(text, /hand real work \(beyond a few quick tool calls\) to a linked session,/);
});

test("linked sessions are the default for handed-off work, subagents only for reviews and small tasks", async () => {
    const text = await sectionFor({});

    assert.match(text, /When you hand work off, use team start by default/);
    assert.match(
        text,
        /Use a subagent only for a review, a second opinion, or a small single task/,
    );
    assert.match(text, /If unsure, start a linked session\./);
    assert.match(text, /As a worker .*you cannot start sessions: use a subagent/);
});

test("with Lead turned off, the section has no lead part", async () => {
    const web = {
        settings: () => {},
        client: () => {},
        route: () => {},
        setting: (name: string) => (name === "lead" ? false : undefined),
    };
    const extension = createAgentTeams(
        {
            linkedSessions: {},
            text: {},
            thinkingLevels: ["off", "low", "high"],
        } as unknown as PocketHost,
        web as never,
    );
    const [section] = (Array.isArray(extension) ? extension[0] : extension).sections ?? [];
    const text = String(
        await section!.render({
            agent: { model: { provider: "a", modelId: "mine" }, tools: [], callable: [] },
        } as never),
    );

    assert.doesNotMatch(text, /You lead/);
    assert.match(text, /When you hand work off, use team start/);
});
