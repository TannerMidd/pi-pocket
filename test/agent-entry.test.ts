// The agent entry of beta 5 (design §2.5, Track D): its tools are the module's, as the manifest lists them, and its
// `ctx.data` reads only what `agent.reads` declares, in its own tool calls, checked again before the answer.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import {
    type ConversationId,
    createRegistry,
    GenerationTask,
    type HookRegistration,
    type PromptSection,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
    AgentFacetHost,
    FACET_HOST_LIMITS,
    FACET_KEY,
    facetOptions,
    type FacetRegistration,
} from "../src/server/agent-facet-host.ts";
import { facetEntry } from "../src/server/agent-facet-loader.ts";
import { AGENT_LIMITS, AgentProcesses } from "../src/server/agent-process.ts";
import type { AgentDataRead, DataService } from "../src/server/data-web.ts";
import { WebPart } from "../src/server/extension-web.ts";

const root = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agent-entry-")));
const dropIn = join(root, "extensions");
const work = join(root, "work");
const lines: string[] = [];
const notices: string[] = [];
const processes = new AgentProcesses(join(root, "data"), (line) => lines.push(line));
const registry = createRegistry();
let requester: { id: string; role: "owner" | "guest" } | undefined = { id: "ann", role: "owner" };
let live: WebPart | undefined;

/** What the facets asked of the data engine; a read waits at `hold` between its 2 checks. */
const reads: { read: AgentDataRead; outcome?: string }[] = [];
let hold: Promise<void> | undefined;
const data = {
    async agentRead(read: AgentDataRead) {
        const seen: (typeof reads)[number] = { read };

        reads.push(seen);

        try {
            await read.live?.("before-read");
            await hold;
            await read.live?.("before-answer");
            seen.outcome = "answered";

            return { rows: [{ title: "One" }] };
        } catch (error) {
            seen.outcome = `refused: ${(error as Error).message}`;

            throw error;
        }
    },
} as unknown as DataService;

mkdirSync(join(dropIn, "notes"), { recursive: true });
mkdirSync(work, { recursive: true });
Object.assign(FACET_HOST_LIMITS, { stepMs: 4000 });
Object.assign(AGENT_LIMITS, { stopMs: 100, killMs: 300 });

const host = new AgentFacetHost({
    folder: join(root, "copies"),
    processes,
    registry,
    webs: {
        live: (file) => (live?.file === file ? live : undefined),
        serviceOf: () => undefined,
    },
    people: {
        requester: () => requester,
        audience: () => (requester === undefined ? [] : [requester]),
    },
    session: () => ({ cwd: work, isSubagent: false, isolated: false }),
    data: () => data,
    redact: (text) => text,
    log: (line) => lines.push(line),
    notice: (message) => notices.push(message),
});

processes.facets = { env: () => process.env, said: (process, said) => host.said(process, said) };

after(async () => {
    host.close();
    await processes.close();
    rmSync(root, { recursive: true, force: true });
});

/** The manifest of `notes`: its agent entry lists `tools`, and reads `notes`. */
const manifest = (tools: readonly string[], reads = true) =>
    JSON.stringify({
        name: "notes",
        api: 3,
        data: { tables: { notes: { version: 1, fields: { title: "str", secret: "str" } } } },
        agent: {
            entry: "notes/agent.ts",
            tools,
            ...(reads && { reads: { notes: { fields: ["title"], tools: ["read"] } } }),
        },
    });

/** The facet: `read` reads with `ctx.data`, and so try its section and its turn note. */
const FACET = `
const attempt = async (what) => {
    if (ctx.data === undefined) {
        return what + " has no ctx.data";
    }
    try {
        return what + " read " + JSON.stringify(await ctx.data.table("notes").query({ where: { title: "One" } }));
    } catch (error) {
        return what + " refused: " + error.message;
    }
};
let ctx;
export default (given) => {
    ctx = given;
    return {
        tools: [
            {
                name: "read",
                description: "Reads notes.",
                parameters: { type: "object", properties: {} },
                async execute() {
                    return { output: await attempt("tool") };
                },
            },
        ],
        harness: {
            sections: [{ key: "peek", render: () => attempt("section") }],
            turnContext: () => attempt("hook"),
        },
    };
};
`;

/** A version of `notes` goes live with this manifest, or tries to. */
async function goLive(pocket: string | undefined): Promise<FacetRegistration> {
    writeFileSync(join(dropIn, "notes", "agent.ts"), FACET);

    if (pocket === undefined) {
        rmSync(join(dropIn, "notes", "pocket.json"), { force: true });
    } else {
        writeFileSync(join(dropIn, "notes", "pocket.json"), pocket);
    }

    const part = new WebPart("notes.ts", dropIn, "Notes");
    const reg: FacetRegistration = {
        module: "notes",
        file: "notes.ts",
        directory: dropIn,
        part,
        facet: { entry: facetEntry("notes", "./notes/agent.ts"), options: facetOptions({}) },
        rpc: undefined,
        settings: () => ({}),
        gone: false,
    };

    part.depth.set(FACET_KEY, reg);
    live = part;
    await host.sync("notes");

    return reg;
}

const extension = () => registry.snapshot().extension("agent-facet:notes");
const toolNames = () => (extension()?.tools ?? []).map((each) => each.name).sort();
let calls = 0;

const api = () =>
    ({
        conversationId: 1 as unknown as ConversationId,
        taskId: 7,
        callId: `call-${++calls}`,
        agent: async () => ({ model: { provider: "faux", modelId: "m" }, tools: [] }),
    }) as never;

function run(name: string, context = withCancel(BACKGROUND_CONTEXT).context) {
    const tool = extension()!.tools!.find((each) => each.name === `notes__${name}`);

    return (tool as ToolRegistration).execute({} as never, api(), context);
}

const text = (result: unknown) =>
    ((result as { output: { text: string }[] }).output ?? []).map((part) => part.text).join("");

test("served tools must be listed; a listed tool that is not served answers feature_unavailable", async () => {
    // A served tool that the manifest does not list fails the load check: nothing is offered.
    await goLive(manifest(["ghost"], false));
    assert.equal(extension(), undefined);
    assert.ok(
        lines.some((line) => /serves notes__read, which its manifest does not list/.test(line)),
        lines.join("\n"),
    );

    // Listed and served, and listed but not served.
    await goLive(manifest(["read", "ghost"]));
    assert.deepEqual(toolNames(), ["notes__ghost", "notes__read"]);
    assert.match(text(await run("ghost")), /^feature_unavailable: notes__ghost:/);
    assert.equal(notices.filter((line) => /does not serve notes__ghost/.test(line)).length, 1);

    // The model is not offered it; the owner hears once, also when the version goes live again.
    const hooks = extension()!.hooks!.find(
        (each: HookRegistration) => each.task === GenerationTask.definition.name,
    )!.handlers as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const sent = (await hooks.beforeProviderRequest!(
        { payload: { tools: [{ name: "notes__read" }, { name: "notes__ghost" }] } },
        api(),
        BACKGROUND_CONTEXT,
    )) as { payload: { tools: { name: string }[] } };

    assert.deepEqual(
        sent.payload.tools.map((each) => each.name),
        ["notes__read"],
    );
    await goLive(manifest(["read", "ghost"]));
    assert.equal(notices.filter((line) => /does not serve notes__ghost/.test(line)).length, 1);

    // A beta 4 module has no manifest: its facet's tools are offered as before.
    await goLive(undefined);
    assert.deepEqual(toolNames(), ["notes__read"]);
});

test("ctx.data: declared reads in the facet's own tool calls only, checked again before the answer", async () => {
    // No agent.reads: no ctx.data.
    await goLive(manifest(["read"], false));
    assert.equal(text(await run("read")), "tool has no ctx.data");

    await goLive(manifest(["read"]));
    reads.length = 0;
    assert.equal(text(await run("read")), 'tool read {"rows":[{"title":"One"}]}');
    assert.equal(reads.length, 1);

    const [{ read }] = reads as [{ read: AgentDataRead }];

    assert.equal(read.module, "notes");
    assert.equal(read.tool, "read", "the tool's own name, without notes__");
    assert.equal(read.table, "notes");
    assert.deepEqual(read.op, { kind: "query", query: { where: { title: "One" } } });
    assert.match(read.request.callId, /^call-/);

    // No ctx.data in a section or a hook: refused, and the engine is never asked.
    const section = extension()!.sections![0] as PromptSection;
    const rendered = await section.render(
        {
            conversationId: 1 as unknown as ConversationId,
            agent: { tools: [], model: { provider: "faux", modelId: "m" } },
        } as never,
        BACKGROUND_CONTEXT,
    );

    assert.match(
        String(rendered),
        /^section refused: ctx.data reads only in one of the facet's own tool calls/,
    );

    const hooks = extension()!.hooks!.find(
        (each: HookRegistration) => each.task === GenerationTask.definition.name,
    )!.handlers as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const said = (await hooks.beforeRequest!(
        { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
        api(),
        BACKGROUND_CONTEXT,
    )) as { messages: { content: { text: string }[] }[] };

    assert.match(said.messages.at(-1)!.content[0]!.text, /hook refused: ctx.data reads only/);
    assert.equal(reads.length, 1);

    // The requester loses steering while the engine reads: the answer does not go back.
    let open!: () => void;

    hold = new Promise((resolve) => (open = resolve));

    const lost = run("read");

    await until(() => reads.length === 2);
    requester = undefined;
    open();
    assert.match(text(await lost), /^tool refused: .*may no longer steer/);
    assert.match(reads[1]!.outcome ?? "", /may no longer steer/);
    requester = { id: "ann", role: "owner" };

    // The tool call ends (Stop) while the engine reads: the answer does not go back either.
    hold = new Promise((resolve) => (open = resolve));

    const stop = withCancel(BACKGROUND_CONTEXT);
    const stopped = run("read", stop.context).catch(() => undefined);

    await until(() => reads.length === 3);
    stop.cancel();
    await stopped;
    open();
    await until(() => reads[2]!.outcome !== undefined);
    assert.match(reads[2]!.outcome!, /tool call ended/);
    hold = undefined;
});

async function until(done: () => boolean, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;

    while (!done()) {
        if (Date.now() > end) {
            throw new Error(`timed out; log:\n${lines.join("\n")}`);
        }

        await delay(20);
    }
}
