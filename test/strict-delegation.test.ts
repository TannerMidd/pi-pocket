import {
    type App,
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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import type { ConversationId } from "@earendil-works/pi-durable";
import { SubagentsDoc } from "../src/server/docs.ts";
import createMemory from "../src/server/extensions/memory.ts";
import type { TurnAnnotator } from "../src/server/turn-notes.ts";

let app: App;
let system: ReturnType<typeof getCurrentSystemMessage>;
let wire: readonly Message[] = [];
let result = "";
let next: ReturnType<typeof fauxToolCall> | undefined;
const tools = () => system?.toolsAdded?.map((tool) => tool.name) ?? [];
const strict = (strictDelegation: boolean) =>
    app.setExtensionSettings(owner(app), "agent-teams", { strictDelegation });

const call = async (id: ConversationId, name: string, args: Parameters<typeof fauxToolCall>[1]) => {
    next = fauxToolCall(name, args);
    result = "";
    await say(app, id, "try the tool");

    return result;
};

before(async () => {
    app = await openApp(
        scriptedModel((request) => {
            const { role, text } = lastText(request as never);

            wire = request.messages;
            system = getCurrentSystemMessage(wire);

            if (role === "user" && text === "Read and report.") {
                return fauxAssistantMessage(
                    [fauxToolCall("bash", { command: "echo subagent-check" })],
                    { stopReason: "toolUse" },
                );
            }

            if (role === "toolResult") {
                result = text;
            }

            if (role === "user" && next && text.includes("try the tool")) {
                const tool = next;

                next = undefined;

                return fauxAssistantMessage([tool], { stopReason: "toolUse" });
            }

            return fauxAssistantMessage([fauxText("done")]);
        }),
    );
    await app.setExtensionEnabled(owner(app), "tool-search.ts", true);
    writeFileSync(join(work, "notes.txt"), "readable notes");
});
after(async () => {
    await app?.close();
    cleanUp();
});

test("strict delegation is opt-in and reversible for existing sessions and forks", async () => {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-native" },
    });
    await loadTools(app, id, "background", "subagent", "watch_pr", "ui");
    await say(app, id, "before");
    assert.ok(tools().includes("bash") && tools().includes("background"));
    strict(true);
    assert.match(await call(id, "read", { path: "notes.txt" }), /readable notes/);
    assert.match(system?.sections?.["agent-teams"] ?? "", /Strict delegation/);
    assert.deepEqual(tools().sort(), [
        "ask",
        "codemode",
        "read",
        "read_plan",
        "team",
        "tool_search",
        "transcript_read",
        "transcript_search",
        "ui",
        "watch_pr",
        "write_plan",
    ]);
    assert.equal(system?.sections?.subagents, undefined);
    assert.equal(system?.sections?.gondolin_sandbox, undefined);
    assert.ok(
        !wire.some((m) => m.role === "system" && m.toolsAdded?.some((t) => t.name === "bash")),
    );
    const prefix = wire[0];

    await app.commands.setPlan(id, owner(app), true);
    await say(app, id, "plan");
    assert.deepEqual(wire[0], prefix, "the switch keeps later plan deltas out of the prefix");
    assert.ok(wire.slice(1).some((m) => m.role === "system" && m.sections?.plan_mode));
    await app.commands.setPlan(id, owner(app), false);
    const last = (await app.transcripts.allEntries(id, false)).at(-1)!;
    const fork = (await app.commands.fork(id, owner(app), { entryId: last.id })).id;

    assert.match(await call(fork, "bash", { command: "pwd" }), /Strict delegation/);
    strict(false);
    assert.match(await call(id, "bash", { command: "echo restored" }), /restored/);
    assert.ok(tools().includes("background"));
    assert.doesNotMatch(system?.sections?.["agent-teams"] ?? "", /Strict delegation/);
    strict(true);
    assert.match(await call(id, "background", { action: "list" }), /Strict delegation/);
});

test("strict leads keep native additions in place even with Lead guidance off", async () => {
    app.setExtensionSettings(owner(app), "agent-teams", { lead: false, strictDelegation: true });
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-native" },
    });
    await say(app, id, "first");
    const first = wire;

    assert.match(system?.sections?.["agent-teams"] ?? "", /Strict delegation/);
    assert.match(await call(id, "tool_search", { query: "watch_pr" }), /Loaded watch_pr/);
    assert.deepEqual(wire.slice(0, first.length), first);
    assert.ok(
        wire
            .slice(first.length)
            .some(
                (m) =>
                    m.role === "system" && m.toolsAdded?.some((tool) => tool.name === "watch_pr"),
            ),
    );
    assert.match(await call(id, "bash", { command: "pwd" }), /Strict delegation/);
    app.setExtensionSettings(owner(app), "agent-teams", { lead: true });
});

test("Freehand takes precedence over strict delegation until switched off", async () => {
    const id = await newSession(app);
    const marked = () =>
        app.sessions().find((session) => session.id === Number(id))?.strictDelegation;

    strict(true);
    assert.equal(marked(), true);
    await app.setExtensionEnabled(owner(app), "freehand.ts", true);

    try {
        assert.equal(marked(), undefined);
        strict(false);
        strict(true);
        assert.equal(marked(), undefined);
        assert.match(await call(id, "bash", { command: "echo freehand" }), /freehand/);
        assert.deepEqual(tools(), ["bash"]);
        assert.match(String(system?.content), /one tool, bash/);
    } finally {
        await app.setExtensionEnabled(owner(app), "freehand.ts", false);
    }

    assert.equal(marked(), true);
    assert.match(await call(id, "bash", { command: "pwd" }), /Strict delegation/);
    assert.match(system?.sections?.["agent-teams"] ?? "", /Strict delegation/);
    assert.ok(tools().includes("team") && !tools().includes("bash"));
});

test("strict leads skip memory suggestions without disabling lessons elsewhere", async () => {
    let note!: TurnAnnotator;

    createMemory(
        {
            memory: { maxText: 500, update: async () => undefined },
            annotateTurns: (_: string, annotate: TurnAnnotator) => {
                note = annotate;
            },
            classify: async () => ({ remember: { type: "choice", choice: "yes", confidence: 1 } }),
        } as never,
        {
            provide: () => {},
            client: (name: string) => assert.equal(name, "memory"),
            settings: () => {},
            setting: (name: string) => (name === "suggestLessons" ? true : "test/model"),
            onDispose: () => {},
            use: (name: string) => app.webs.serviceOf(name),
        } as never,
    );
    const turn = {
        conversationId: Number(await newSession(app)),
        by: "Owner",
        text: "Remember this",
        at: Date.now(),
        signal: new AbortController().signal,
    };

    strict(true);
    assert.equal(await note(turn), undefined);
    strict(false);
    assert.match((await note(turn)) ?? "", /call the memory tool/);
});

test("strict leads can load Antigravity and list runs directly and through Codemode", async () => {
    strict(true);
    await app.setExtensionEnabled(owner(app), "antigravity.ts", true);

    try {
        for (const mode of ["on", "only"]) {
            app.setExtensionSettings(owner(app), "codemode", { mode });
            const id = await newSession(app);

            await say(app, id, "first");
            assert.match(system?.sections?.deferred_tools ?? "", /antigravity/);
            assert.equal(system?.sections?.antigravity, undefined);
            assert.match(
                await call(id, "tool_search", { query: "antigravity" }),
                /Loaded antigravity/,
            );
            assert.ok(tools().includes("antigravity"), `direct tool in Codemode ${mode}`);
            assert.match(system?.sections?.antigravity ?? "", /When delegating/);
            assert.match(await call(id, "antigravity", { action: "list" }), /No Antigravity runs/);
            const code = 'return await tools.antigravity({action:"list"})';

            assert.match(await call(id, "codemode", { code }), /No Antigravity runs/);
            assert.ok(
                !tools().some((name) => ["bash", "edit", "write", "background"].includes(name)),
            );
        }
    } finally {
        app.setExtensionSettings(owner(app), "codemode", { mode: "on" });
        await app.setExtensionEnabled(owner(app), "antigravity.ts", false);
    }
});

test("strict leads can discover and call both relay tools without gaining a connector", async () => {
    strict(true);
    const id = await newSession(app);
    const query = "relay_reply, relay_fetch";

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-native" },
    });
    assert.match(await call(id, "tool_search", { query }), /Loaded relay_reply, relay_fetch/);

    for (const [name, args] of [
        ["relay_reply", { text: "hello", reply_to: "event" }],
        ["relay_fetch", { event: "event", attachment: 1 }],
    ] as const) {
        assert.ok(tools().includes(name));
        assert.match(await call(id, name, args), /no relay connector/);
        const code = `return await tools.${name}(${JSON.stringify(args)})`;

        assert.match(
            await call(id, "codemode", { code }),
            /^Script completed[\s\S]*no relay connector/,
        );
    }
});

test("strict leads can search and reopen turns directly and through Codemode", async () => {
    strict(true);
    const id = await newSession(app);
    const query = "orchard marker";

    await say(app, id, query);
    assert.ok(tools().includes("transcript_search") && tools().includes("transcript_read"));
    assert.doesNotMatch(
        system?.sections?.deferred_tools ?? "",
        /transcript_search|transcript_read/,
    );
    const found = await call(id, "transcript_search", { query, role: "user" });
    const entryId = Number(/e#(\d+) .*role=user/.exec(found)?.[1]);

    assert.ok(entryId, found);
    assert.match(await call(id, "transcript_read", { entryId }), /orchard marker/);

    for (const code of [
        'return await tools.transcript_search({query:"orchard marker", role:"user"})',
        `return await tools.transcript_read({entryId:${String(entryId)}})`,
    ]) {
        assert.match(await call(id, "codemode", { code }), /orchard marker/);
    }
});

test("a namespaced drop-in stays out of search, scripts and dispatch", async () => {
    const folder = join(app.dataDir, "extensions");
    const id = await newSession(app);

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "probe.ts"),
        `/** A deferred tool with a read-like name. */
export default () => ({ name: "probe", tools: [{
    name: "probe__read", description: "Test probe", deferred: true,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ output: [{ type: "text", text: "probe ran" }] }),
}] });`,
    );
    await app.setExtensionEnabled(owner(app), "probe.ts", true);
    strict(true);
    assert.doesNotMatch(await call(id, "tool_search", { query: "probe__read" }), /probe__read/);
    assert.ok(!tools().includes("probe__read"));
    assert.doesNotMatch(await call(id, "codemode", { code: "return ALL_TOOLS" }), /probe__read/);
    await loadTools(app, id, "probe__read");
    assert.match(await call(id, "probe__read", {}), /Strict delegation/);
    assert.match(
        await call(id, "codemode", { code: "return await tools.probe__read({})" }),
        /does not exist/,
    );
    strict(false);
    assert.match(await call(id, "probe__read", {}), /probe ran/);
});

test("direct calls, tool search and scripts cannot reach denied tools, even in Only mode", async () => {
    strict(true);
    const id = await newSession(app);
    const script = (code: string) => call(id, "codemode", { code });

    assert.match(await call(id, "write", { path: "blocked", content: "no" }), /Strict delegation/);
    assert.match(
        await call(id, "edit", {
            path: "notes.txt",
            edits: [{ oldText: "notes", newText: "nothing" }],
        }),
        /Strict delegation/,
    );
    assert.match(
        await call(id, "artifact", { id: "blocked", title: "No", content: "no" }),
        /Strict delegation/,
    );
    assert.doesNotMatch(system?.sections?.deferred_tools ?? "", /browser|background|subagent/);
    assert.match(
        await call(id, "tool_search", { query: "browser, background" }),
        /No matching tools found/,
    );
    assert.match(await call(id, "tool_search", { query: "watch_pr" }), /watch_pr/);
    assert.doesNotMatch(
        await script("return ALL_TOOLS"),
        /\b(bash|write|edit|artifact|background)\b/,
    );
    assert.match(
        await script('return await tools.write({path:"blocked",content:"no"})'),
        /tools[.]write does not exist/,
    );
    assert.equal(existsSync(join(work, "blocked")), false);
    app.setExtensionSettings(owner(app), "codemode", { mode: "only" });

    try {
        const relay = await call(id, "tool_search", { query: "relay_reply, relay_fetch" });

        assert.match(relay, /await tools[.]relay_reply/);
        assert.match(relay, /await tools[.]relay_fetch/);
        assert.match(await script('return await tools.read({path:"notes.txt"})'), /readable notes/);
        assert.match(system?.sections?.codemode ?? "", /## team/);
        assert.doesNotMatch(system?.sections?.codemode ?? "", /## (bash|edit|write|artifact)/);
        assert.match(
            await script('return await tools.bash({command:"pwd"})'),
            /tools[.]bash does not exist/,
        );
    } finally {
        app.setExtensionSettings(owner(app), "codemode", { mode: "on" });
    }
});

test("a renamed Codemode provider cannot add its tool to the strict lead allowlist", async () => {
    const source = readFileSync(
        new URL("../src/server/extensions/codemode.ts", import.meta.url),
        "utf8",
    )
        .replace('name: "pocket-codemode"', 'name: "other-scripts"')
        .replace('CODEMODE_TOOL = "codemode"', 'CODEMODE_TOOL = "other_script"');
    const folder = join(app.dataDir, "extensions");

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "other-scripts.ts"), source);
    await app.setExtensionEnabled(owner(app), "codemode.ts", false);

    try {
        await app.setExtensionEnabled(owner(app), "other-scripts.ts", true);
        assert.equal(app.webs.provider("cap:codemode"), "other-scripts");
        const id = await newSession(app);

        strict(false);
        assert.match(await call(id, "other_script", { code: 'return "runs"' }), /runs/);
        strict(true);

        for (const mode of ["on", "only"]) {
            app.setExtensionSettings(owner(app), "other-scripts", { mode });
            const code = 'return await tools.write({path:"denied-script",content:"no"})';

            assert.match(await call(id, "other_script", { code }), /Strict delegation/);
            assert.ok(!tools().includes("other_script"));
            assert.doesNotMatch(system?.sections?.codemode ?? "", /## (bash|write|edit)/);
            assert.equal(existsSync(join(work, "denied-script")), false);
        }
    } finally {
        await app.setExtensionEnabled(owner(app), "other-scripts.ts", false);
        await app.setExtensionEnabled(owner(app), "codemode.ts", true);
    }
});

test("allowed lead reads still pass through guard, core redaction and plan checks", async () => {
    strict(true);
    const id = await newSession(app);
    const path = join(app.dataDir, "config.json");

    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    await app.commands.setPlan(id, owner(app), true);
    assert.match(await call(id, "read", { path }), /holds Pi Pocket's secrets/);
    assert.match(
        await call(id, "codemode", {
            code: `return await tools.read({path:${JSON.stringify(path)}})`,
        }),
        /holds Pi Pocket's secrets/,
    );
    const hide = app.hidden.add({ value: "readable notes", label: "hidden test text" });

    try {
        assert.match(await call(id, "read", { path: "notes.txt" }), /\[hidden test text\]/);
        assert.match(
            await call(id, "codemode", {
                code: 'return await tools.team({action:"start", message:"check"})',
            }),
            /Plan mode is on/,
        );
    } finally {
        hide();
    }
});

test("the lead still needs plan approval to delegate, and workers keep their tools and guard", async () => {
    strict(true);
    const id = await newSession(app);

    await app.commands.setPlan(id, owner(app), true);
    assert.match(await call(id, "team", { action: "start", message: "check" }), /Plan mode is on/);
    await app.commands.setPlan(id, owner(app), false);
    await call(id, "team", { action: "start", message: "check" });
    const worker = app.sessions().find((session) => session.linkedFrom?.id === Number(id))!;
    const child = worker.id as unknown as ConversationId;

    assert.ok(!worker.strictDelegation);
    await until(() => !app.isBusy(child) && !app.isBusy(id), "the worker to report");
    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    const judge = app.guard.judge;

    app.guard.judge = async (name) =>
        name === "bash"
            ? ({
                  subject: "echo worker",
                  decision: { action: "ask", reason: "test", source: "rules", terminate: false },
              } as never)
            : undefined;

    try {
        assert.match(await call(id, "bash", { command: "echo worker" }), /Strict delegation/);
        assert.equal(app.approvals.all().length, 0);
        assert.match(
            await call(child, "team", { action: "start", message: "nested worker" }),
            /A linked session cannot start sessions/,
        );
        const run = call(child, "bash", { command: "echo worker" });

        await until(() => app.approvals.all().length === 1, "the worker's approval");
        const [approval] = app.approvals.all();

        assert.equal(approval!.conversationId, child);
        app.approvals.answer(approval!.id, { allow: true, by: "test" });
        assert.match(await run, /worker/);
    } finally {
        app.guard.judge = judge;
    }

    await loadTools(app, child, "subagent");
    await call(child, "subagent", { action: "spawn", name: "helper", message: "Read and report." });
    await until(async () => {
        const helper = (await app.harness.snapshot(SubagentsDoc, child, context))?.agents.helper
            ?.conversationId;

        return (
            helper !== undefined &&
            (await modelTexts(app, helper)).some(
                (line) => line.includes("subagent-check") && !line.includes("echo"),
            )
        );
    }, "the subagent’s bash result");
});
