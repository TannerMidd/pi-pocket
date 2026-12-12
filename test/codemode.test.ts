// Codemode: scripts call the conversation's tools through the same steps as direct calls, hooks included.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { obj, str } from "@earendil-works/pi-schema";
import {
    defineExtension,
    defineTool,
    hook,
    ToolTask,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import { CodemodeStoreDoc } from "../src/server/docs.ts";
import createCodemode from "../src/server/extensions/codemode.ts";
import createGuard from "../src/server/extensions/guard.ts";
import { Approvals, type PocketHost } from "../src/server/host.ts";

const context = BACKGROUND_CONTEXT;

const echo = defineTool({
    name: "echo",
    description: "Echo text",
    parameters: obj({ text: str() }, { open: true }),
    execute: async (args) => ({ output: [{ type: "text", text: `echo:${args.text}` }] }),
});
/** Streams its output and returns no content, like bash. */
const shell = defineTool({
    name: "bash",
    description: "Run a command",
    parameters: obj({ command: str() }, { open: true }),
    outputLimits: { retain: "tail" },
    execute: async (args, api) => {
        api.output(`ran ${args.command}`);
        api.output(new TextEncoder().encode(" ✓"));

        return {};
    },
});

type Fake = ReturnType<typeof fakeApi>;

/** Just enough of a tool invocation for codemode: memos, the store document, and the agent's tools and hooks. */
function fakeApi(tools: ToolRegistration[], extensions: ReturnType<typeof defineExtension>[] = []) {
    const memos = new Map<string, unknown>();
    const store = { values: {} as Record<string, unknown> };

    const memo = async (name: string, ...rest: unknown[]) => {
        if (rest.length === 1) {
            return memos.get(name);
        }

        if (!memos.has(name)) {
            memos.set(name, rest[0]);
        }

        return memos.get(name);
    };

    return {
        store,
        api: {
            taskId: 41,
            conversationId: 3,
            callId: "call-1",
            env: undefined,
            agent: async () => ({
                tools: [...tools, codemodeTool],
                callable: [...tools, codemodeTool],
                extensions,
                sections: [],
                thinkingLevel: "off",
            }),
            output: () => {},
            diagnostic: () => {},
            details: async () => {},
            memo,
            snapshot: async (doc: { definition?: { kind: string } }) =>
                doc === CodemodeStoreDoc ? store : undefined,
            commit: async (change: (tx: unknown) => unknown) => change({ doc: async () => store }),
        },
    };
}

const host = {
    approvals: new Approvals(
        () => undefined,
        () => false,
    ),
} as unknown as PocketHost;
const codemodeTool = createCodemode(host).tools![0]!;

const run = async (fake: Fake, code: string) => {
    const result = await codemodeTool.execute({ code } as never, fake.api as never, context);

    return {
        ...result,
        text: (result.output ?? []).map((part) => (part.type === "text" ? part.text : "")).join(""),
    };
};

test("a script calls tools, gets their text, and returns a value", async () => {
    const fake = fakeApi([echo, shell]);
    const result = await run(
        fake,
        `const a = await tools.echo({ text: "hi" }); const b = await tools.bash({ command: "ls" }); text(ALL_TOOLS.map((t) => t.name).join(",")); return [a, b];`,
    );

    assert.equal(result.isError, undefined);
    assert.match(result.text, /echo,bash/, "codemode cannot call itself");
    assert.match(result.text, /\["echo:hi","ran ls ✓"\]/);
});

test("nested calls are checked like direct ones: hooks that rewrite or block, and hooks that fail", async () => {
    const policy = defineExtension({
        name: "policy",
        hooks: [
            hook(ToolTask, {
                beforeTool: async (call) => {
                    const command = (call.arguments as { command?: string }).command;

                    if (command === "rm -rf /") {
                        return { block: "not that" };
                    }

                    if (command === "boom") {
                        throw new Error("hook failed");
                    }

                    if (command === "short") {
                        return { arguments: { command: "rewritten" } };
                    }

                    return undefined;
                },
            }),
        ],
    });
    const fake = fakeApi([shell], [policy]);
    const result = await run(
        fake,
        `const outcomes = await Promise.allSettled([
			tools.bash({ command: "rm -rf /" }),
			tools.bash({ command: "boom" }),
			tools.bash({ command: "short" }),
		]);
		return outcomes.map((o) => o.status === "fulfilled" ? o.value : "ERR " + o.reason.message);`,
    );
    const values = JSON.parse(result.text.split("Output:\n")[1]!) as string[];

    assert.equal(values[0], "ERR Tool call blocked: not that");
    assert.equal(values[1], "ERR Tool call blocked: hook failed");
    assert.equal(values[2], "ran rewritten ✓");
});

test("a hook sees each nested call's own id, and a hook that sleeps holds the call back", async () => {
    const seen: string[] = [];
    const gate = defineExtension({
        name: "gate",
        hooks: [
            hook(ToolTask, {
                beforeTool: async (call, api) => {
                    seen.push((api as unknown as { callId: string }).callId);

                    // A gate that waits (Pi Durable parks a direct call): a script cannot wait for its wake.
                    return (call.arguments as { command?: string }).command === "gated"
                        ? { sleep: { until: Date.now() + 60_000 } }
                        : undefined;
                },
            }),
        ],
    });
    const fake = fakeApi([shell], [gate]);
    const result = await run(
        fake,
        `const outcomes = await Promise.allSettled([tools.bash({ command: "one" }), tools.bash({ command: "gated" })]);
		return outcomes.map((o) => o.status === "fulfilled" ? o.value : "ERR " + o.reason.message);`,
    );
    const values = JSON.parse(result.text.split("Output:\n")[1]!) as string[];

    assert.deepEqual(seen.sort(), ["call-1/1", "call-1/2"]);
    assert.equal(values[0], "ran one ✓");
    assert.equal(
        values[1],
        "ERR Tool call blocked: a hook holds this bash call back until later, which a codemode script cannot wait for: call it directly",
    );
});

test("a nested call cannot park (Pi Durable 1.6): the tool's cancel runs, and the call fails", async () => {
    const cancelled: unknown[] = [];
    const waits = defineTool({
        name: "waits",
        description: "Waits for a wake",
        parameters: obj({}, { open: true }),
        execute: async () => ({
            kind: "sleep",
            checkpoint: { step: 1 },
            until: Date.now() + 60_000,
        }),
        cancel: async (_args, api) => void cancelled.push(api.checkpoint),
    });
    const result = await run(
        fakeApi([waits]),
        `try { await tools.waits({}); return "no error"; } catch (error) { return error.message; }`,
    );

    assert.match(result.text, /Tool waits waits to be woken, which a codemode script cannot do/);
    assert.deepEqual(cancelled, [{ step: 1 }]);
});

test("store() values last across scripts; failed scripts keep their output and change nothing", async () => {
    const fake = fakeApi([echo]);

    await run(
        fake,
        `store("count", (load("count") ?? 0) + 1); store("gone", 1); store("gone", undefined);`,
    );
    await run(fake, `store("count", load("count") + 1);`);
    assert.deepEqual(fake.store.values, { count: 2 });
    const failed = await run(
        fake,
        `store("count", 99); text("partial"); await tools.echo({ text: "y" }); throw new Error("oops");`,
    );

    assert.equal(failed.isError, true);
    assert.match(
        failed.text,
        /^Script failed[\s\S]*partial[\s\S]*Script error:\nError: oops[\s\S]*Tool calls made before the failure \(they are not undone\): echo \(ok\)/,
    );
    assert.deepEqual(fake.store.values, { count: 2 });
});

test("with Lancet Guard asking, each nested call waits for its own answer, even in parallel", async () => {
    const approvals = new Approvals(
        () => "alex",
        (_id, by) => by === "alex",
    );
    const guardHost = {
        approvals,
        requesterOf: () => "alex",
        canSteer: (_id: unknown, by: string) => by === "alex",
        guard: {
            judge: async (_tool: string, args: { command: string }) => ({
                subject: args.command,
                decision: { action: "ask", source: "test", reason: "risky" },
            }),
        },
    } as unknown as PocketHost;
    const guard = createGuard(guardHost);
    const fake = fakeApi([shell], [guard]);
    const running = run(
        fake,
        `const [a, b] = await Promise.allSettled([tools.bash({ command: "one" }), tools.bash({ command: "two" })]);
		return [a.status === "fulfilled" ? a.value : a.reason.message, b.status === "fulfilled" ? b.value : b.reason.message];`,
    );
    let pending = approvals.all();

    for (let index = 0; index < 200 && pending.length < 2; index++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        pending = approvals.all();
    }

    assert.equal(pending.length, 2, "both calls ask");
    assert.notEqual(pending[0]!.id, pending[1]!.id);
    const one = pending.find((request) => request.subject === "one")!;
    const two = pending.find((request) => request.subject === "two")!;

    assert.ok(approvals.answer(one.id, { allow: true, by: "Alex" }));
    assert.ok(approvals.answer(two.id, { allow: false, by: "Sam" }));
    const result = await running;
    const [first, second] = JSON.parse(result.text.split("Output:\n")[1]!) as string[];

    assert.equal(first, "ran one ✓");
    assert.match(
        second!,
        /^Tool call blocked: Sam denied this bash call after Lancet Guard asked \(risky\)/,
    );
});

test("a script makes at most 200 tool calls: the 201st is refused, and the script goes on", async () => {
    const fake = fakeApi([echo]);
    const result = await run(
        fake,
        `const out = [];
		for (let i = 0; i < 201; i++) {
			try { await tools.echo({ text: String(i) }); out.push("ok"); } catch (e) { out.push(e.message); }
		}
		return [out.filter((x) => x === "ok").length, out[200]];`,
    );
    const [ok, refused] = JSON.parse(result.text.split("Output:\n")[1]!) as [number, string];

    assert.equal(result.isError, undefined, "the script completes");
    assert.equal(ok, 200);
    assert.equal(
        refused,
        "This script made 200 tool calls, the most one script can make. Split the work into more scripts.",
    );
});

test("a script's calls ask for at most 20 approvals: the next call is refused, and the script goes on", async () => {
    const approvals = new Approvals(
        () => "alex",
        (_id, by) => by === "alex",
    );
    const guardHost = {
        approvals,
        requesterOf: () => "alex",
        canSteer: (_id: unknown, by: string) => by === "alex",
        guard: {
            judge: async (_tool: string, args: { command: string }) => ({
                subject: args.command,
                decision: { action: "ask", source: "test", reason: "risky" },
            }),
        },
    } as unknown as PocketHost;
    const tool = createCodemode(guardHost).tools![0]!;
    const fake = fakeApi([shell], [createGuard(guardHost)]);
    let done = false;
    let asked = 0;
    // A person allows each call as it asks.
    const answering = (async () => {
        while (!done) {
            for (const request of approvals.all()) {
                asked += 1;
                approvals.answer(request.id, { allow: true, by: "Alex" });
            }

            await new Promise((resolve) => setTimeout(resolve, 2));
        }
    })();
    const result = await tool.execute(
        {
            code: `const out = [];
		for (let i = 0; i < 22; i++) {
			try { await tools.bash({ command: "c" + i }); out.push("ok"); } catch (e) { out.push(e.message); }
		}
		return [out.filter((x) => x === "ok").length, out[20], out[21]];`,
        } as never,
        fake.api as never,
        context,
    );

    done = true;
    await answering;
    const text = (result.output ?? [])
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
    const [ok, refused, again] = JSON.parse(text.split("Output:\n")[1]!) as [
        number,
        string,
        string,
    ];
    const message =
        "Tool call blocked: This script's calls asked for 20 approvals, the most one script can ask for. Split the work into more scripts.";

    assert.equal(result.isError, undefined, "the script completes");
    assert.equal(ok, 20);
    assert.equal(asked, 20, "no 21st card");
    assert.equal(refused, message);
    assert.equal(again, message);
});

test("parallel calls also ask for at most 20 approvals: no 21st card shows, and the rest are blocked", async () => {
    const approvals = new Approvals(
        () => "alex",
        (_id, by) => by === "alex",
    );
    const guardHost = {
        approvals,
        requesterOf: () => "alex",
        canSteer: (_id: unknown, by: string) => by === "alex",
        guard: {
            // A slow judgment: every call has started before the first card shows.
            judge: async (_tool: string, args: { command: string }) => {
                await new Promise((resolve) => setTimeout(resolve, 50));

                return {
                    subject: args.command,
                    decision: { action: "ask", source: "test", reason: "risky" },
                };
            },
        },
    } as unknown as PocketHost;
    const tool = createCodemode(guardHost).tools![0]!;
    const fake = fakeApi([shell], [createGuard(guardHost)]);
    let created = 0;
    let peak = 0;
    const stop = approvals.observe((change) => {
        if (change.event === "created") {
            created += 1;
            peak = Math.max(peak, approvals.all().length);
        }
    });
    let done = false;
    // A person allows the cards only once they all show: the calls ask at the same time.
    const answering = (async () => {
        while (!done) {
            if (approvals.all().length >= 20) {
                for (const request of approvals.all()) {
                    approvals.answer(request.id, { allow: true, by: "Alex" });
                }
            }

            await new Promise((resolve) => setTimeout(resolve, 2));
        }
    })();
    const result = await tool.execute(
        {
            code: `const all = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => tools.bash({ command: "c" + i })));
		return [all.filter((x) => x.status === "fulfilled").length, [...new Set(all.filter((x) => x.status === "rejected").map((x) => x.reason.message))]];`,
        } as never,
        fake.api as never,
        context,
    );

    done = true;
    await answering;
    stop();
    const text = (result.output ?? [])
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("");
    const [ok, refused] = JSON.parse(text.split("Output:\n")[1]!) as [number, string[]];

    assert.equal(result.isError, undefined, "the script completes");
    assert.equal(created, 20, "20 cards in all");
    assert.equal(peak, 20, "never more than 20 at once");
    assert.equal(ok, 20);
    assert.deepEqual(refused, [
        "Tool call blocked: This script's calls asked for 20 approvals, the most one script can ask for. Split the work into more scripts.",
    ]);
});

test("Only mode on a server from before host.toolNames hides nothing", () => {
    const web = { settings: () => {}, setting: () => "only", provide: () => {} };

    assert.deepEqual(createCodemode(host, web as never).wraps, []);
});
