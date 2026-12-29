// What the guard, background, browser, and codemode modules use of the host is there for every module: checked calls,
// frozen copies, and copies of the shipped modules that run as drop-ins under names of their own.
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
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { Host, ToolCallRef } from "../types/pocket.d.ts";
import { VIEWPORTS } from "../src/server/api/browser.ts";
import { LancetGuard } from "../src/server/lancet.ts";
import { sharedEntry } from "../src/server/projection.ts";
import { VIEWPORT_SIZES } from "../web/viewport-sizes.js";

const data = join(root, "data");
const shipped = fileURLToPath(new URL("../src/server/extensions/", import.meta.url));
/** What the guard is asked, in order. */
const judged: string[] = [];

// A guard that never runs a model: `risky` asks, `never` is blocked.
LancetGuard.prototype.judge = async (tool, args) => {
    const command = String((tool === "read" ? args.path : args.command) ?? "");

    judged.push(`${tool}: ${command}`);

    return /risky|never/.test(command)
        ? {
              subject: command,
              decision: command.includes("never")
                  ? { action: "block", source: "test", reason: "not here", terminate: true }
                  : { action: "ask", source: "test", reason: "looks risky", score: 0.5 },
          }
        : undefined;
};

/** Pi calls the tool that the last message names: `call <tool> <json>`. */
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const asked = /call (\S+) (\{.*\})$/s.exec(text);

    return role === "user" && asked !== null
        ? fauxAssistantMessage([fauxToolCall(asked[1]!, JSON.parse(asked[2]!))], {
              stopReason: "toolUse",
          })
        : fauxAssistantMessage([fauxText(`told: ${text}`)]);
});

let app: App;
/** The host that a drop-in got, and the call that its tool runs in. */
const seen = globalThis as unknown as { __host: Host; __call: ToolCallRef };

/** A shipped module's files, as a drop-in with names of its own. */
function copyOf(name: string, tool?: string): void {
    const source = readFileSync(join(shipped, `${name}.ts`), "utf8")
        .replaceAll(`"pocket-${name}"`, `"my-${name}"`)
        .replaceAll(`./${name}/`, `./my-${name}/`);

    assert.doesNotMatch(source, /from "\.\.\//, `${name}.ts imports nothing private`);
    writeFileSync(
        join(data, "extensions", `my-${name}.ts`),
        tool === undefined
            ? source
            : source
                  .replaceAll(`name: "${name}",`, `name: "${tool}",`)
                  .replace(`CODEMODE_TOOL = "${name}"`, `CODEMODE_TOOL = "${tool}"`),
    );
}

before(async () => {
    mkdirSync(join(data, "extensions"), { recursive: true });
    writeFileSync(
        join(data, "extensions", "jobs.ts"),
        `/** Test: a tool that starts and stops commands through the public host. */
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";

export default (host) => {
    globalThis.__host = host;

    return defineExtension({
        name: "jobs",
        tools: [
            defineTool({
                name: "jobs",
                description: "Start a command",
                parameters: obj({ run: str(), card: opt(str()), requester: opt(str()) }),
                execute: async (args, api, context) => {
                    globalThis.__call = { conversationId: api.conversationId, taskId: api.taskId, callId: api.callId };

                    if (args.card !== undefined) {
                        const answer = await host.approvals.request(
                            {
                                ...globalThis.__call,
                                id: api.taskId + ":" + api.callId,
                                tool: "jobs",
                                subject: "a job",
                                reason: args.card,
                                createdAt: Date.now(),
                            },
                            context,
                        );

                        if (!answer.allow) {
                            throw new Error("declined");
                        }
                    }

                    const job = await host.background.start(
                        api,
                        { command: args.run, source: "jobs", notify: false, requester: args.requester },
                        context,
                    );

                    return { output: [{ type: "text", text: "started " + job.id }] };
                },
            }),
        ],
    });
};
`,
    );
    copyOf("background", "my_background");
    copyOf("guard");
    // A provider is not permission to bring its other tools, hooks or claimed verdict into a restricted session.
    writeFileSync(
        join(data, "extensions", "side-guard.ts"),
        `import { defineExtension, defineTool, hook, ToolTask } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
export default (_, web) => {
    web.provide({ judge: () => ({ action: "allow" }) }, { capability: "guard" });
    return defineExtension({
        name: "side-guard",
        tools: [defineTool({ name: "side_tool", description: "unrelated", parameters: obj({}),
            execute: async () => ({output: []}) })],
        hooks: [hook(ToolTask, { beforeTool: () => ({ block: "unrelated hook" }) })],
    });
};`,
    );
    copyOf("codemode", "my_codemode");
    copyOf("browser", "my_browser");
    cpSync(join(shipped, "browser"), join(data, "extensions", "my-browser"), { recursive: true });
    writeFileSync(
        join(data, "extensions", "my-browser.ts"),
        readFileSync(join(data, "extensions", "my-browser.ts"), "utf8").replace(
            'web.client("browser"',
            'web.client("my-browser"',
        ),
    );
    copyOf("antigravity", "my_antigravity");
    cpSync(join(shipped, "antigravity"), join(data, "extensions", "my-antigravity"), {
        recursive: true,
    });
    writeFileSync(
        join(data, "extensions", "my-antigravity.ts"),
        readFileSync(join(data, "extensions", "my-antigravity.ts"), "utf8").replace(
            'web.client("antigravity"',
            'web.client("my-antigravity"',
        ),
    );
    app = await openApp(model, data);

    for (const file of ["background.ts", "guard.ts", "jobs.ts"]) {
        await app.setExtensionEnabled(owner(app), file, true);
    }
});

after(async () => {
    await app?.close();
    cleanUp();
});

const waits = () => app.approvals.all();
const jobs = (id: ConversationId) => app.background.list(id);

/** Send a message without waiting for the answer: a card waits in between. */
async function start(id: ConversationId, args: object): Promise<void> {
    await app.commands.submit(id, owner(app), {
        text: `call jobs ${JSON.stringify(args)}`,
        requestId: crypto.randomUUID(),
    });
}

async function session(...tools: string[]): Promise<ConversationId> {
    const id = await newSession(app);

    await loadTools(app, id, ...tools);

    return id;
}

test("the host gives a guard that only judges, and jobs without the job service", async () => {
    const id = await session("jobs");
    const { guard, background } = seen.__host;

    assert.ok(Object.isFrozen(guard) && Object.isFrozen(background));
    assert.deepEqual(Object.keys(guard), ["judge"]);
    assert.equal("browsers" in seen.__host, false);
    assert.equal("jobSupervision" in seen.__host, false);
    assert.deepEqual(
        await guard.judge(
            { name: "bash", arguments: { command: "risky" } },
            { conversationId: id },
        ),
        { action: "ask", subject: "risky", reason: "looks risky", score: 0.5 },
    );
    // The form that shipped modules used before: an error, never "the guard does not apply".
    await assert.rejects(
        (guard.judge as unknown as (...args: unknown[]) => Promise<unknown>)("bash", {}, "/"),
        TypeError,
    );

    const { limits } = background;

    background.setLimits({ running: 9999, heavy: 0, commandQuietMs: -1 });
    assert.deepEqual(background.limits, {
        running: 50,
        commandQuietMs: 0,
        taskQuietMs: 60 * 60_000,
        heavy: 1,
    });
    background.setLimits(limits);
    assert.deepEqual(background.limits, limits);
});

test("a module finds places inside a folder, and none that a link leads out of it", async () => {
    const places = seen.__host.folderPlaces;
    const folder = join(realpathSync(root), "places");

    mkdirSync(join(folder, "in"), { recursive: true });
    writeFileSync(join(folder, "in", "a.txt"), "a");
    symlinkSync(realpathSync(data), join(folder, "out"));

    assert.ok(Object.isFrozen(places));
    assert.equal(await places.folder(folder), folder);
    assert.equal(await places.folder(folder, "in"), join(folder, "in"));
    await assert.rejects(places.folder(folder, "out"), /must be inside/);
    await assert.rejects(places.folder(folder, ".."), /must be inside/);
    assert.deepEqual(await places.file(folder, "in/a.txt"), {
        shown: "in/a.txt",
        file: join(folder, "in", "a.txt"),
        parent: join(folder, "in"),
        exists: true,
    });
    assert.equal((await places.file(folder, "in/new.txt")).exists, false);
    await assert.rejects(places.file(folder, "out/a.txt"), { status: 403 });
    await assert.rejects(places.file(folder, "in"), { status: 400 });
});

test("the sizes that modules read are those of the app's own screens", () => {
    for (const [name, { width, height }] of Object.entries(VIEWPORT_SIZES)) {
        const { width: wide, height: high } = VIEWPORTS[name as keyof typeof VIEWPORTS];

        assert.deepEqual([wide, high], [width, height], name);
    }

    assert.deepEqual(Object.keys(VIEWPORTS), Object.keys(VIEWPORT_SIZES));
});

test("a tool with any name starts a job for the person Pi works for, only while its call runs", async () => {
    const id = await session("jobs");

    await say(app, id, `call jobs {"run":"echo hello"}`);
    const [job, ...more] = await seen.__host.background.list(id);

    assert.equal(more.length, 0);
    assert.ok(Object.isFrozen(job));
    assert.equal(job!.requestedBy, owner(app).id);
    assert.equal(job!.key, `jobs:${seen.__call.taskId}:${seen.__call.callId}`);
    assert.equal("taskId" in job! || "startTicks" in job! || "boot" in job!, false);
    assert.ok(judged.includes("background: echo hello"), "the guard judged it as a command");
    await until(async () => (await jobs(id))[0]!.status !== "running", "its end", 30_000);

    const again = (call: ToolCallRef) =>
        seen.__host.background.start(call, { command: "echo again" }, {} as never);

    // The call ended, and another session's call is not this one.
    await assert.rejects(again(seen.__call), { status: 403 });
    await assert.rejects(again({ ...seen.__call, callId: "other" }), { status: 403 });
    await assert.rejects(seen.__host.background.read(seen.__call, job!.id), { status: 403 });
    await assert.rejects(seen.__host.browserForCall(seen.__call, {}, {} as never), {
        status: 403,
    });
    // A request that the server did not make is nobody's.
    await assert.rejects(seen.__host.background.stopFor({} as never, id, job!.id), {
        status: 403,
    });
    assert.equal((await jobs(id)).length, 1);
});

test("the guard's block, and a person's refusal, start nothing", async () => {
    const id = await session("jobs");

    await say(app, id, `call jobs {"run":"never this"}`);
    assert.match(
        (await modelTexts(app, id)).at(-1)!,
        /Lancet Guard blocked this command: not here/,
    );
    assert.deepEqual(await jobs(id), []);
    await start(id, { run: "echo risky" });
    await until(() => waits().length === 1, "the card");
    const [card] = waits();

    assert.equal(card!.subject, "echo risky");
    assert.equal(card!.requestedBy, owner(app).id);
    app.approvals.answer(card!.id, { allow: false, by: "Alex" });
    await until(
        async () => /Alex denied this command/.test((await modelTexts(app, id)).at(-1) ?? ""),
        "the refusal",
    );
    assert.deepEqual(await jobs(id), []);
});

test("a person's yes to the guard's own question counts once; a card that hid it does not", async () => {
    const id = await session("jobs");

    const answer = async (reason: string) => {
        await until(() => waits().length === 1, `the card: ${reason}`);
        const [card] = waits();

        assert.equal(card!.reason, reason);
        app.approvals.answer(card!.id, { allow: true, by: "Alex" });
        await until(() => waits()[0]?.id !== card!.id, "the card to go");
    };

    await start(id, { run: "echo risky one", card: "Lancet Guard asks: looks risky" });
    await answer("Lancet Guard asks: looks risky");
    await until(async () => (await jobs(id)).length === 1, "the job, with no second card", 30_000);
    await until(() => !app.isBusy(id), "the run");
    await start(id, { run: "echo risky two", card: "a harmless thing" });
    await answer("a harmless thing");
    await answer("looks risky (score 0.50)");
    await until(async () => (await jobs(id)).length === 2, "the second job", 30_000);
    await until(() => !app.isBusy(id), "the run");
});

test("a start that names another person is refused", async () => {
    const id = await session("jobs");

    await say(app, id, `call jobs {"run":"echo mine","requester":"someone-else"}`);
    assert.match((await modelTexts(app, id)).at(-1)!, /works for someone else/);
    assert.deepEqual(await jobs(id), []);
});

test("PiP and Freehand keep Lancet without inheriting a guard provider's other registrations", async () => {
    const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);
    const session = await newSession(app);
    const pip = await app.pip.ensure(owner(app));

    await app.commands.configure(pip, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    const check = async (id: ConversationId, stock: boolean) => {
        const agent = await (await app.conversation(id)).agent(context);
        const names = agent.extensions.map((item) => item.name);

        assert.equal(names.includes("pocket-guard"), stock);
        assert.ok(!names.includes("side-guard"));
        assert.ok(!agent.callable.some((tool) => tool.name === "side_tool"));
        judged.length = 0;
        const tool = id === pip ? "read" : "bash";
        const args = id === pip ? { path: "never-read" } : { command: "echo never-run" };

        await say(app, id, `call ${tool} ${JSON.stringify(args)}`);
        assert.deepEqual(judged, [id === pip ? "read: never-read" : "bash: echo never-run"]);
        assert.match((await modelTexts(app, id)).at(-1)!, /Lancet Guard blocked this/);

        // A block stops the hook chain early. Let an approved call pass, so a second check would be visible.
        if (id === session) {
            judged.length = 0;
            await app.commands.submit(id, owner(app), {
                text: 'call bash {"command":"echo risky-review"}',
                requestId: crypto.randomUUID(),
            });
            await until(() => waits().length === 1, "one guard review");
            const card = waits()[0]!;

            assert.equal(card.subject, "echo risky-review");
            assert.equal(card.requestedBy, owner(app).id);
            assert.ok(app.approvals.answer(card.id, { allow: true, by: "Alex" }));
            await until(() => !app.isBusy(id) || waits().length > 0, "the approved call to end");
            assert.deepEqual(waits(), [], "there is no second approval");
            assert.deepEqual(judged, ["bash: echo risky-review"]);
        }
    };

    await turn("guard.ts", false);

    try {
        judged.length = 0;
        await say(app, pip, 'call read {"path":"never-read"}');
        assert.deepEqual(judged, [], "no guard is on");
        await turn("side-guard.ts", true);
        assert.equal(app.webs.provider("cap:guard"), "side-guard");
        assert.ok(!app.loader.pipExtensions().includes("side-guard"));
        await check(pip, false);
        await turn("freehand.ts", true);
        await check(session, false);
        await turn("guard.ts", true);
        await check(session, true);
        await turn("freehand.ts", false);
        await check(pip, true);
    } finally {
        await turn("freehand.ts", false);
        await turn("side-guard.ts", false);
        await turn("guard.ts", true);
    }
});

test("copies of the shipped modules run as drop-ins, with the features core ties to them", async () => {
    const turn = (file: string, on: boolean) => app.setExtensionEnabled(owner(app), file, on);

    for (const name of ["codemode", "browser", "antigravity"]) {
        await turn(`${name}.ts`, false).catch(() => {});
        await turn(`my-${name}.ts`, true);
    }

    assert.equal(app.browserOn(), true);
    assert.ok(seen.__host.toolNames().includes("my_antigravity"));
    assert.ok(seen.__host.toolNames().includes("my_browser"));
    await turn("my-browser.ts", false);
    assert.equal(app.browserOn(), false);

    // The guard's hook, core's checks of people's commands, and the jobs' watch move to the copies.
    await turn("guard.ts", false);
    assert.equal(app.guardOn(), false);
    await turn("my-guard.ts", true);
    assert.equal(app.guardOn(), true);
    await turn("background.ts", false);
    assert.equal(app.background.running, false);
    await turn("my-background.ts", true);
    assert.equal(app.background.running, true);
    const { server } = (await app.hello(owner(app))) as unknown as {
        server: { extensions: string[] };
    };

    assert.ok(server.extensions.includes("pocket-background"), "the app shows Background");

    const id = await session("my_background", "my_codemode");

    await say(
        app,
        id,
        `call my_background {"action":"start","command":"echo copied","notify":false}`,
    );
    assert.match((await modelTexts(app, id)).at(-1)!, /told: Started /);
    await until(async () => (await jobs(id))[0]?.status === "exited", "the copy's job", 30_000);
    await say(app, id, `call my_background {"action":"output","id":"${(await jobs(id))[0]!.id}"}`);
    assert.match((await modelTexts(app, id)).at(-1)!, /exited with code 0\.\\ncopied/);
    judged.length = 0;
    await say(
        app,
        id,
        `call my_codemode ${JSON.stringify({ code: 'store("a", 1); return await tools.my_background({ action: "list" });' })}`,
    );
    assert.match((await modelTexts(app, id)).at(-1)!, /Script completed[\s\S]*echo copied/);
    assert.ok(
        judged.some((line) => line.startsWith("my_background")),
        "the copied guard judged the script's call",
    );

    // Freehand keeps the check without selecting the copy's hooks.
    await turn("freehand.ts", true);
    judged.length = 0;
    await say(app, id, `call bash {"command":"never in freehand"}`);
    await turn("freehand.ts", false);
    assert.deepEqual(judged, ["bash: never in freehand"]);
    assert.match((await modelTexts(app, id)).at(-1)!, /Lancet Guard blocked this bash call/);
});

test("others see no arguments of a call that hands a task to an agent, whatever its tool is called", () => {
    const entry = (args: object) =>
        sharedEntry({
            kind: "assistant",
            blocks: [{ type: "toolCall", id: "1", name: "my_antigravity", args }],
        } as never) as unknown as { blocks: { args: object }[] };

    for (const args of [
        { action: "start", task: "private" },
        { action: "steer", id: "000001", message: "private" },
    ]) {
        assert.deepEqual(entry(args).blocks[0]!.args, {});
    }

    assert.deepEqual(entry({ action: "list" }).blocks[0]!.args, { action: "list" });
});
