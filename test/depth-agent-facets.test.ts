// Part 2, acceptance test 1 (agent facets, Track 3): a facet edited live in the middle of a turn finishes its running
// call on the old generation, serves the next call and the next prompt from the new one, and disposes the old one once.
// A facet that hangs costs only its own session: Stop ends it in under 1 s, the server and other sessions go on, and
// Undo brings the good generation back. No facet loads in an isolated workspace, and one that opens SQLite itself is
// refused before it runs.
import {
    cleanUp,
    context,
    lastText,
    newSession,
    owner,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import { type DepthWorld, openWorld, startDropIn } from "./fixtures/depth-kit.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

after(cleanUp);

const FILE = "notes.ts";
const FACET = "notes/agent.ts";
const LOG = join(root, "facet.log");
const GATE = join(root, "facet.gate");

/** The server part: the facet, and the RPC it calls. */
const NOTES = `export default (_host: any, web: any) => {
    web.agentFacet("./notes/agent.ts");
    web.agentRpc({ search: (payload: any) => "found " + payload.q });
};
`;

/** Generation `g` of the facet. `spin` adds a tool that never returns; `imports` is put at the top. */
function facet(g: number, { spin = false, imports = "" } = {}): string {
    return `${imports}
import { appendFileSync, existsSync } from "node:fs";

const say = (line: string) => appendFileSync(${JSON.stringify(LOG)}, line + "\\n");
const empty = { type: "object", properties: {} };

export default (ctx: any) => {
    say("g${g} load " + ctx.session.conversationId);

    return {
        tools: [
            {
                name: "slow",
                description: "Slow work.",
                parameters: empty,
                async execute() {
                    say("g${g} slow start");
                    while (!existsSync(${JSON.stringify(GATE)})) {
                        await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                    say("g${g} slow done");
                    return { output: "slow:g${g}" };
                },
            },
            {
                name: "search",
                description: "Search notes.",
                parameters: { type: "object", properties: { q: { type: "string" } } },
                async execute(args: any) {
                    return { output: "search:g${g}:" + (await ctx.serverCall("search", { q: args.q })) };
                },
            },
            ${
                spin
                    ? `{
                name: "spin",
                description: "Never returns.",
                parameters: empty,
                async execute() {
                    say("g${g} spin start");
                    for (;;) {}
                },
            },`
                    : ""
            }
        ],
        harness: { sections: [{ key: "active-notes", render: () => "active-notes g${g}" }] },
        dispose(reason: string) {
            say("g${g} dispose " + reason);
        },
    };
};
`;
}

const lines = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").trim().split("\n") : []);

interface Seen {
    readonly system: string;
    readonly tools: readonly string[];
}

/**
 * The scripted model: "use <tool> [<tool>...]" calls each tool in turn, one per step, then answers "done". It keeps the
 * system prompt and the tool names of each request.
 */
function facetModel(seen: Seen[]) {
    return scriptedModel((request) => {
        const { messages, systemPrompt, tools } = request as {
            messages: { role: string; content: unknown }[];
            systemPrompt?: string;
            tools?: { name: string }[];
        };

        // The scripted model gets the prompt as `system` messages, and only the last one counts.
        seen.push({
            system:
                (systemPrompt ?? "") +
                JSON.stringify(
                    messages.filter((message) => message.role === "system").at(-1) ?? "",
                ),
            tools: (tools ?? []).map(({ name }) => name),
        });

        const asked = messages.findLast((message) => message.role === "user");
        const plan = /use (.+)$/.exec(lastText({ messages: asked ? [asked] : [] }).text)?.[1];
        const calls = plan?.split(" ") ?? [];
        const done = messages
            .slice(messages.lastIndexOf(asked!))
            .filter((message) => message.role === "toolResult").length;
        const next = calls[done];

        return next === undefined
            ? fauxAssistantMessage([fauxText("done")])
            : fauxAssistantMessage(
                  [fauxToolCall(`notes__${next}`, next === "search" ? { q: "x" } : {})],
                  {
                      stopReason: "toolUse",
                  },
              );
    });
}

async function setUp(t: TestContext, seen: Seen[]): Promise<DepthWorld | undefined> {
    const world = await openWorld(["agentFacets"], facetModel(seen));

    writeFileSync(LOG, "");

    if (
        !(await startDropIn(
            t,
            world,
            { [FILE]: NOTES, [FACET]: facet(1) },
            FILE,
            3,
            "web.agentFacet (agent-facet-web.ts)",
        ))
    ) {
        await world.close();

        return undefined;
    }

    return world;
}

/** Send `text` as the owner without waiting; returns how to wait for the turn. */
async function start(world: DepthWorld, id: ConversationId, text: string) {
    const { submissionId } = await world.app.commands.submit(id, owner(world.app), {
        text,
        requestId: crypto.randomUUID(),
    });

    return async () => (await world.app.harness.submission(submissionId, context))!.wait(context);
}

async function until(check: () => boolean, what: string) {
    const started = Date.now();

    while (!check()) {
        assert.ok(Date.now() - started < 30_000, `waited for ${what}: ${lines().join(" | ")}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

const toolTexts = async (world: DepthWorld, id: ConversationId) =>
    (await (await world.app.harness.conversation(id, context))!.context(context)).messages
        .filter((message) => message.role === "toolResult")
        .map((message) => JSON.stringify(message.content));

test("a facet edited mid-turn swaps generations at the next call and disposes the old one once", async (t) => {
    const seen: Seen[] = [];
    const world = await setUp(t, seen);

    if (world === undefined) {
        return;
    }

    try {
        const id = await newSession(world.app);
        const turn = await start(world, id, "use slow search");

        await until(() => lines().includes("g1 slow start"), "the slow call");
        await world.applyStaged(FILE, { [FACET]: facet(2) });
        // The running call is not restarted or cut off by the swap.
        assert.equal(lines().includes("g1 dispose reload"), false, "g1 waits for its call");
        writeFileSync(GATE, "");
        await turn();

        const results = await toolTexts(world, id);

        assert.match(results[0]!, /slow:g1/);
        assert.match(results[1]!, /search:g2:found x/);
        assert.equal(lines().filter((line) => line === "g1 dispose reload").length, 1);
        assert.ok(lines().indexOf("g1 slow done") < lines().indexOf("g1 dispose reload"));
        // The model request after the swap has generation 2's section, not generation 1's.
        assert.match(seen.at(-1)!.system, /active-notes g2/);
        assert.doesNotMatch(seen.at(-1)!.system, /active-notes g1/);
    } finally {
        await world.close();
    }
});

test("a hanging facet holds only its session: Stop ends it fast, and Undo restores the good one", async (t) => {
    const seen: Seen[] = [];
    const world = await setUp(t, seen);

    if (world === undefined) {
        return;
    }

    try {
        const id = await newSession(world.app);
        const other = await newSession(world.app);

        await say(world.app, id, "use search");
        await world.applyStaged(FILE, { [FACET]: facet(2, { spin: true }) });

        const spinning = await start(world, id, "use spin");

        await until(() => lines().includes("g2 spin start"), "the spin");

        // The server answers, and another session works, while the facet spins.
        const asked = Date.now();
        const me = await world.call("me");

        assert.equal(me.status, 200);
        assert.ok(Date.now() - asked < 200, `GET /api/me took ${Date.now() - asked} ms`);
        await say(world.app, other, "hello");

        const stopped = Date.now();

        await world.app.commands.abort(id, owner(world.app));
        await spinning();
        assert.ok(Date.now() - stopped < 1000, `Stop took ${Date.now() - stopped} ms`);

        // Undo puts generation 1 back, and the session uses it.
        await world.undo(FILE);
        await say(world.app, id, "use search");
        assert.match((await toolTexts(world, id)).at(-1)!, /search:g1:found x/);
    } finally {
        await world.close();
    }
});

test("no facet loads in an isolated workspace, and one that opens SQLite itself is refused", async (t) => {
    const seen: Seen[] = [];
    const world = await setUp(t, seen);

    if (world === undefined) {
        return;
    }

    const backing = join(root, "isolated-facets");

    mkdirSync(backing, { recursive: true });

    const remove = world.app.registerWorkspaceProvider("sandbox", {
        isolated: true as const,
        env: (): ExecutionEnv => new NodeExecutionEnv({ cwd: backing }),
        resolveCwd: async (cwd: string) => cwd,
    });

    try {
        const id = await newSession(world.app, "sandbox://facets/workspace");

        await say(world.app, id, "use search");
        assert.equal(
            lines().some((line) => line.endsWith(` ${id}`)),
            false,
            "the facet did not load",
        );
        // A call to the facet's tool fails there, and the prompt has no facet section.
        const [result] = await toolTexts(world, id);

        assert.ok(result, "the model called notes__search");
        assert.doesNotMatch(result, /search:g/);
        assert.doesNotMatch(seen.at(-1)!.system, /active-notes/);

        for (const [imports, name] of [
            ['import { DatabaseSync } from "node:sqlite";\nvoid DatabaseSync;', /node:sqlite/],
            ['import { openStore } from "@earendil-works/chord";\nvoid openStore;', /openStore/],
        ] as const) {
            await assert.rejects(world.applyStaged(FILE, { [FACET]: facet(3, { imports }) }), name);
        }

        assert.equal(
            lines().some((line) => line.startsWith("g3")),
            false,
        );
    } finally {
        remove();
        await world.close();
    }
});
