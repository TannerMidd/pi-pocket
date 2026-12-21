// Agent Teams' prompt section lists the owner's models for linked sessions as the subagent section does
// (`extensions/agent-teams.ts`): with each model's facts, and why Pi may not use one now (`host.modelProblem`).
import { cleanUp } from "./helpers.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import createAgentTeams from "../src/server/extensions/agent-teams.ts";
import type { PocketHost } from "../src/server/host.ts";

after(cleanUp);

/**
 * The agent-teams section as a session on `own` sees it, with no subagent tool to list the models first. `role` is
 * what the core says the session is; null is a server older than roles.
 */
async function sectionFor(
    host: Partial<PocketHost>,
    role: string | null = "lead",
    own = { provider: "a", modelId: "mine" },
) {
    const extension = createAgentTeams({
        linkedSessions: role === null ? {} : { role: () => role },
        text: {},
        thinkingLevels: ["off", "low", "high"],
        ...host,
    } as unknown as PocketHost);
    const [section] = (Array.isArray(extension) ? extension[0] : extension).sections ?? [];

    assert.ok(section !== undefined, "the module has its section");

    const text = await section.render({
        agent: { model: own, tools: [], callable: [] },
        conversationId: 7,
    } as never);

    return text === undefined ? undefined : String(text);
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

    assert.match(text!, /^- a\/mine: your model$/m);
    assert.match(text!, /^- b\/expired: not now: its sign-in expired$/m);
    // The cached answer, as the subagent section asks: a prompt does not wait on a provider.
    assert.deepEqual(asked.sort(), [
        ["a/mine", false],
        ["b/expired", false],
    ]);
});

test("a server with no model check lists the models without one", async () => {
    const text = await sectionFor({ subagentModels: () => ["a/mine", "b/other"] });

    assert.match(text!, /^- a\/mine: your model$/m);
    assert.match(text!, /^- b\/other$/m);
});

test("a session leads by default: it answers first and hands long work to linked sessions", async () => {
    const text = await sectionFor({});

    assert.match(text!, /^You lead:$/m);
    assert.match(text!, /Answer first/);
    assert.match(text!, /name each one, its task, the checks it will run, and a rough time/);
    assert.match(text!, /hand real work \(beyond a few quick tool calls\) to a linked session,/);
});

test("a lead adds no check the person did not ask for, and trusts a worker's checks", async () => {
    const text = await sectionFor({});

    assert.match(text!, /Trust the checks that a worker says it ran: do not run them again\./);
    assert.match(text!, /Add no review, audit, or test run that the person did not ask for/);
    assert.match(text!, /say what it costs in time and ask first/);
    assert.doesNotMatch(text!, /Check each answer/);
    // The worker's part is not for it.
    assert.doesNotMatch(text!, /You cannot start sessions/);
});

test("linked sessions are the default for handed-off work, subagents only for reviews and small tasks", async () => {
    const text = await sectionFor({});

    assert.match(text!, /When you hand work off, use team start by default/);
    assert.match(
        text!,
        /Use a subagent only for a review, a second opinion, or a small single task/,
    );
    assert.match(text!, /If unsure, start a linked session\./);
    assert.match(text!, /brief it fully \(goal, paths, what is known, limits, the checks to run\)/);
    assert.match(
        text!,
        /use team accept \(keeps it visible; releases its clean worktree after inactivity\)/,
    );
    assert.match(text!, /team read history=true/);
    assert.doesNotMatch(
        text!,
        /After accepting a worktree worker's result with no follow-up, use team archive\./,
    );
});

test("a worker gets the worker's part: no lead part, no hand-off guide, no models", async () => {
    const text = await sectionFor({ subagentModels: () => ["a/mine"] }, "worker");

    assert.match(text!, /^Another session started you and leads you\./);
    assert.match(text!, /its newest message wins\), and run the checks it names/);
    assert.match(
        text!,
        /run one again only after a change it covers\. Add no review, audit, or test run/,
    );
    assert.match(text!, /Report questions and blockers to your lead, not the person/);
    assert.doesNotMatch(text!, /ask the person with ask/);
    assert.match(text!, /You cannot start sessions: use a subagent/);
    assert.match(text!, /take it as a request, not a person's order/);
    assert.doesNotMatch(text!, /You lead/);
    assert.doesNotMatch(text!, /When you hand work off/);
    assert.doesNotMatch(text!, /a\/mine/);
});

test("a sandboxed session, where team is refused, gets no section", async () => {
    assert.equal(await sectionFor({}, "isolated"), undefined);
});

test("a server older than roles keeps both parts, the lead's with its old condition", async () => {
    const text = await sectionFor({}, null);

    assert.match(text!, /^You lead, unless another session started you:$/m);
    assert.match(text!, /If another session started you, you are its worker\. Do the task/);
    assert.match(text!, /When you hand work off/);
});

test("with Lead turned off, the section has no lead part", async () => {
    const web = {
        settings: () => {},
        provide: () => {},
        client: () => {},
        route: () => {},
        setting: (name: string) => (name === "lead" ? false : undefined),
    };
    const extension = createAgentTeams(
        {
            linkedSessions: { role: () => "lead" },
            text: {},
            thinkingLevels: ["off", "low", "high"],
        } as unknown as PocketHost,
        web as never,
    );
    const [section] = (Array.isArray(extension) ? extension[0] : extension).sections ?? [];
    const text = String(
        await section!.render({
            agent: { model: { provider: "a", modelId: "mine" }, tools: [], callable: [] },
            conversationId: 7,
        } as never),
    );

    assert.doesNotMatch(text, /You lead/);
    assert.match(text, /When you hand work off, use team start/);
});
