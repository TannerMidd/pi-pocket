/** Claude models through the person's own Claude Code (`src/server/extensions/claude-code/`), with a stand-in for that program. */
import {
    type App,
    cleanUp,
    loadTools,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { type Api, type Message, type Model, normalizeContext } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { CLAUDE_CODE, ClaudeCode } from "../src/server/extensions/claude-code/provider.ts";

const fake = join(import.meta.dirname, "fake-claude.ts");
const dir = join(root, "fake-claude");
const log = join(dir, "log.jsonl");

type Noted = {
    pid: number;
    argv?: string[];
    system?: string;
    settings?: unknown;
    env?: Record<string, string>;
    request?: { role: string; content: { type: string; text?: string }[] }[];
};

const noted = () =>
    readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Noted);
const starts = () => noted().filter((line) => line.argv !== undefined);
const requests = () => noted().flatMap((line) => line.request ?? []);
const set = (name: string, text: string) => writeFileSync(join(dir, name), text);

const alive = (pid: number) => {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};

const running = () => starts().filter(({ pid }) => alive(pid)).length;
const signedIn = '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}';

let app: App;

/** A session on Claude Code's Opus. */
async function claudeSession(): Promise<ConversationId> {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: CLAUDE_CODE, modelId: "opus" },
        thinkingLevel: "medium",
    });

    return id;
}

before(async () => {
    mkdirSync(dir);
    process.env.FAKE_CLAUDE = dir;
    process.env.ANTHROPIC_API_KEY = "sk-not-for-claude-code";
    set("status.json", '{"loggedIn":false}');
    set("mode", "");
    writeFileSync(log, "");
    app = await openApp(scriptedModel());
});
beforeEach(() => {
    set("mode", "");
    writeFileSync(log, "");
});
after(async () => {
    await app?.close();
    cleanUp();
});

const row = async () => {
    await app.providers.checkAll(10_000);

    return app.providers.list(true).find((each) => each.id === CLAUDE_CODE)!;
};

test("the Providers sheet says what is missing, and has the plan's models once Claude Code is signed in", async () => {
    const none = await row();

    assert.match(none.about!, /^Install Claude Code/);
    assert.deepEqual([none.configured, none.apiKey, none.oauth], [false, false, null]);

    // 0.2.64 has no `auth`: it would ask a model "auth status".
    const old = join(dir, "old-claude");
    const prompts = join(dir, "prompts");

    writeFileSync(
        old,
        `#!/bin/sh\nif [ "$1" = --version ]; then echo "0.2.64 (Claude Code)"; else echo "$@" >> "${prompts}"; fi\n`,
        { mode: 0o755 },
    );
    process.env.PI_POCKET_CLAUDE = old;
    assert.match((await row()).about!, /^Claude Code 0\.2\.64 is too old .*Install it again/);

    // With a new one beside it, that one is used.
    process.env.PI_POCKET_CLAUDE = [old, fake].join(delimiter);
    assert.match((await row()).about!, /^Not signed in\. Run on this computer: claude auth login$/);

    set("status.json", "Unknown command");
    assert.match((await row()).about!, /Update it: claude update$/);

    set("status.json", signedIn);
    const ready = await row();

    assert.equal(ready.about, undefined);
    assert.deepEqual([ready.configured, ready.label ?? ready.source], [true, "Claude Max"]);
    assert.deepEqual([ready.apiKey, ready.oauth], [false, null], "no sign-in of Pi Pocket's own");
    assert.throws(() => app.providers.startLogin(owner(app), CLAUDE_CODE, "api_key"), {
        status: 400,
        message: /claude auth login/,
    });
    assert.deepEqual(
        app.models.getModels(CLAUDE_CODE).map((model) => [model.id, model.name]),
        [
            ["opus", "Claude Opus 5.6"],
            ["haiku", "Claude Haiku 5.5"],
        ],
    );

    // With an API key, and with a kind of sign-in that is not known, it claims no plan.
    set(
        "status.json",
        '{"loggedIn":true,"authMethod":"api_key","apiKeySource":"/login managed key"}',
    );
    const byKey = await row();

    assert.match(
        byKey.about!,
        /^Signed in with an API key: use is billed to it\. .*claude auth login$/,
    );
    assert.deepEqual([byKey.configured, byKey.models], [true, 2]);
    assert.doesNotMatch(JSON.stringify([byKey.name, byKey.label, byKey.source]), /plan|Max/);
    set("status.json", '{"loggedIn":true,"authMethod":"something_new"}');
    const unknown = await row();

    assert.deepEqual([unknown.about, unknown.configured], [undefined, true]);
    assert.doesNotMatch(JSON.stringify([unknown.name, unknown.label, unknown.source]), /plan|Max/);

    // Signed out in Claude Code: its models go, and a refresh does not bring them back.
    set("status.json", '{"loggedIn":false}');
    assert.match((await row()).about!, /^Not signed in/);
    await app.models.refresh({ allowNetwork: true, providers: [CLAUDE_CODE] });
    assert.equal(app.models.getModels(CLAUDE_CODE).length, 0);
    assert.match(
        app.providers.list(true).find((each) => each.id === CLAUDE_CODE)!.about!,
        /^Not signed in/,
    );
    set("status.json", signedIn);
    assert.equal((await row()).models, 2);
    assert.equal(existsSync(prompts), false, "the old one never got a prompt");
});

test("Pi runs the tools, in one process that has only them", async () => {
    const id = await claudeSession();

    await say(app, id, 'call bash {"command":"echo one-$((1+1))"}\ncall bash {"command":"exit 3"}');
    const texts = (await modelTexts(app, id)).join("\n");

    assert.match(texts, /one-2/, "Pi's own bash ran");
    assert.match(texts, /echo: .*exited with code 3/, "the model got the results");
    await say(app, id, "and again");
    assert.match((await modelTexts(app, id)).at(-1)!, /echo: .*and again/);

    const [start, ...more] = starts();

    assert.equal(more.length, 0, "the next message went to the same process");
    const args = start!.argv!;
    const after = (name: string) => args[args.indexOf(name) + 1];

    assert.equal(after("--tools"), "", "none of Claude Code's own tools");
    assert.equal(after("--setting-sources"), "", "no settings of the person or the project");
    assert(args.includes("--strict-mcp-config"), "no other MCP server");
    assert.deepEqual(start!.settings, { disableAllHooks: true, showThinkingSummaries: true });
    assert.equal(after("--model"), "opus");
    assert.equal(after("--effort"), "medium");
    assert.match(start!.system!, /bash/, "Pi's own prompt");
    assert.equal(start!.env!.ANTHROPIC_API_KEY, undefined, "the plan's sign-in counts");
    assert.equal(start!.env!.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1");
    assert.match(start!.env!.NO_PROXY!, /127\.0\.0\.1$/);
    assert.equal(start!.env!.no_proxy, start!.env!.NO_PROXY);
});

test("Plan mode holds back a tool that Claude Code asks for", async () => {
    const id = await claudeSession();
    const file = join(work, "claude-planned.txt");

    await app.commands.setPlan(id, owner(app), true);
    await say(app, id, `call write ${JSON.stringify({ path: file, content: "no" })}`);
    assert.equal(existsSync(file), false);
    assert.match((await modelTexts(app, id)).at(-1)!, /echo: .*Plan mode is on/);
});

test("Lancet Guard blocks a command, or waits for a person's yes or no, in the same process", async (t) => {
    // Its rules that need no model: Pi Pocket's secrets are blocked, and a command on its live database asks.
    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    t.after(() => app.setExtensionEnabled(owner(app), "guard.ts", false));
    const id = await claudeSession();
    const file = (name: string) => join(work, `guard-${name}.txt`);
    const run = (command: string) => say(app, id, `call bash ${JSON.stringify({ command })}`);
    const last = async () => (await modelTexts(app, id)).at(-1)!;

    await run(`echo ran > ${file("block")}; cat ${join(app.dataDir, "config.json")}`);
    assert.equal(existsSync(file("block")), false);
    assert.match(await last(), /echo: .*Lancet Guard blocked this bash call/);

    for (const [name, allow] of [
        ["yes", true],
        ["no", false],
    ] as const) {
        const asked = requests().length;
        const sent = run(`echo pocket.sqlite > ${file(name)}`);

        await until(() => app.approvals.forConversation(id).length === 1, `the question (${name})`);
        const seen = requests().length;

        await pause(200);
        assert.equal(existsSync(file(name)), false, "it does not run before the answer");
        assert.equal(requests().length, seen, "the model waits too");
        assert(seen > asked && app.isBusy(id));
        const [card] = app.approvals.forConversation(id);

        assert.equal(await app.answerApproval(card!.id, allow, owner(app)), true);
        await sent;
        assert.equal(existsSync(file(name)), allow);
        assert.equal(/denied this bash call/.test(await last()), !allow);
        await say(app, id, `after ${name}`);
        assert.match(await last(), new RegExp(`echo: .*after ${name}`));
    }

    assert.equal(starts().length, 1, "one process did all of it");
    assert.equal(running(), 1);
});

test("Stop ends the process, during an answer and during a tool", async () => {
    for (const text of ["hang", 'call bash {"command":"sleep 60"}']) {
        writeFileSync(log, "");
        const id = await claudeSession();

        await app.commands.submit(id, owner(app), { text, requestId: crypto.randomUUID() });
        await until(() => requests().length > 0, "the request");
        await until(() => running() === 1 && app.isBusy(id), "the run");
        await app.commands.abort(id, owner(app));
        await until(() => running() === 0, `the process to end after Stop (${text})`);
        await until(() => !app.isBusy(id), "the run to end");

        // What was said stays: a new process gets it.
        await say(app, id, "go on");
        const last = JSON.stringify(noted().at(-1)!.request);

        assert.match(last, /go on/);
        assert(last.includes(text.slice(0, 4)), "the history is there");
    }
});

test("another model starts another process, with the whole history", async () => {
    const id = await claudeSession();

    await say(app, id, 'call bash {"command":"echo kept"}');
    await app.commands.configure(id, owner(app), {
        model: { provider: CLAUDE_CODE, modelId: "haiku" },
    });
    await say(app, id, "now you");
    await until(() => running() === 1, "the first process to end");
    assert.equal(starts().length, 2);
    const last = noted().at(-1)!.request!;

    assert.deepEqual(
        last.map((message) => message.role),
        ["user", "assistant", "user", "assistant", "user"],
    );
    assert.match(JSON.stringify(last), /mcp__pi__bash.*kept.*echo: .*now you/);
});

test("the process ends with an accepted worker, an archived session, and a removed one", async () => {
    const lead = await newSession(app);

    await say(app, lead, "hello");
    await app.allowSubagentModel(owner(app), `${CLAUDE_CODE}/opus`, true);
    const worker = await app.linkedSessions.start(
        lead,
        { message: "a task", model: `${CLAUDE_CODE}/opus` },
        "claude-worker",
    );

    await until(() => requests().length > 0 && !app.isBusy(worker.session), "the worker");
    assert.equal(running(), 1, "it waits for a next message");
    // An open process is no work: the worker counts as finished, and the lead has its answer.
    await until(
        async () => (await modelTexts(app, lead)).some((text) => text.includes("echo: ")),
        "the report",
    );
    await until(() => !app.isBusy(lead), "the lead");
    await app.linkedSessions.accept(lead, { to: worker.address }, "claude-accept");
    await until(() => running() === 0, "the accepted worker's process to end");

    const archived = await claudeSession();

    await say(app, archived, "hello");
    assert.equal(running(), 1);
    await app.commands.updateSession(archived, owner(app), { archived: true });
    await until(() => running() === 0, "the archived session's process to end");

    // One that people wrote in again, and then removed.
    await say(app, archived, "hello again");
    assert.equal(running(), 1);
    const [outcome] = await app.sessionCleanup.remove(owner(app).id, [Number(archived)]);

    assert.equal(outcome!.done, true, JSON.stringify(outcome));
    await until(() => running() === 0, "the removed session's process to end");
});

test("a subagent's process ends with its run, and its session's stays", async () => {
    const id = await claudeSession();

    await loadTools(app, id, "subagent");
    const spawn = { action: "spawn", name: "helper", message: "hello helper" };

    await say(app, id, `call subagent ${JSON.stringify(spawn)}`);
    await until(
        async () =>
            (await modelTexts(app, id)).some((text) => text.includes("[subagent helper answered")),
        "the helper to report",
    );
    await until(() => !app.isBusy(id) && running() === 1, "the helper's process to end");
    assert.equal(starts().length, 2);
    assert.equal(alive(starts()[0]!.pid), true);
});

test("a plan's limit comes with its end, and Pi Pocket waits for it", async () => {
    const id = await claudeSession();

    await app.commands.submit(id, owner(app), { text: "limit", requestId: crypto.randomUUID() });
    await until(() => app.limits.waitFor(Number(id)) !== undefined, "the wait");
    const left = app.limits.waitFor(Number(id))!.until! - Date.now();

    assert(left > 59 * 60_000 && left < 62 * 60_000, `until the limit ends: ${left}`);
    await app.commands.abort(id, owner(app));
    await until(() => !app.isBusy(id), "the run to end");
    app.limits.reset(CLAUDE_CODE);
});

test("4 idle processes stay open, or as many as the owner says; one at work never counts", async () => {
    const say1 = async (id: ConversationId) => say(app, id, "hello");
    const pidOf = () => starts().at(-1)!.pid;
    const atWork = await claudeSession();

    await app.commands.submit(atWork, owner(app), {
        text: 'call bash {"command":"sleep 60"}',
        requestId: crypto.randomUUID(),
    });
    await until(() => requests().length > 0, "the tool to run");
    const waits = pidOf();
    const sessions: ConversationId[] = [];
    const pids: number[] = [];

    for (let index = 0; index < 5; index++) {
        sessions.push(await claudeSession());
        await say1(sessions[index]!);
        pids.push(pidOf());
    }

    await until(() => !alive(pids[0]!), "the one that rests longest to end");
    assert.deepEqual(pids.slice(1).map(alive), [true, true, true, true]);
    assert.equal(alive(waits), true, "a process that waits for a tool stays");

    // Its session goes on in a new process, with its history, and the next one ends.
    await say1(sessions[0]!);
    assert.match(JSON.stringify(noted().at(-1)!.request), /hello.*echo: .*hello/);
    await until(() => !alive(pids[1]!), "the next one to end");

    await app.setExtensionSettings(owner(app), CLAUDE_CODE, { resting: 1 });
    await say1(sessions[4]!);
    await until(() => running() === 2, "all but the newest and the one at work to end");
    assert.deepEqual([alive(waits), alive(pids[4]!)], [true, true]);
    await app.setExtensionSettings(owner(app), CLAUDE_CODE, { resting: null });
    await app.commands.abort(atWork, owner(app));
    await until(() => running() === 1, "the stopped one to end");
});

const model = () => app.models.getModels(CLAUDE_CODE)[0] as Model<Api>;

const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });

/** Whether the run that `alone` asks for goes on. */
let works = false;

/** Claude Code without the app around it. */
const alone = (name: string) =>
    new ClaudeCode({
        dir: join(root, name),
        env: () => ({ ...process.env }),
        placeOf: async (id) => ({
            conversation: Number(id),
            session: Number(id),
            cwd: work,
            running: () => works,
        }),
        resting: () => 4,
    });

/** The stand-in waits for a call of a tool that it has, and goes on by itself after any other. */
const tools = [{ name: "bash", description: "", parameters: { type: "object" } }];

const ask = (claude: ClaudeCode, messages: Message[]) =>
    claude.provider
        .streamSimple(model(), normalizeContext({ messages, tools }), { sessionId: "1" })
        .result();

test("a process ends an hour after its last answer, and its files with it", async (t) => {
    const claude = alone("idle");
    const files = () => readdirSync(join(root, "idle")).length;

    t.after(() => claude.close());
    t.mock.timers.enable({ apis: ["setTimeout"] });
    assert.equal((await ask(claude, [user("hello")])).stopReason, "stop");
    t.mock.timers.tick(59 * 60_000);
    assert.equal(running() > 0 && files() === 1, true);
    const { pid } = starts().at(-1)!;

    t.mock.timers.tick(60_000);
    t.mock.timers.reset();
    await until(() => !alive(pid), "the idle process to end");
    assert.equal(files(), 0);
});

test("a process that waits for a running tool stays for longer than an hour", async (t) => {
    const claude = alone("long-tool");

    t.after(() => claude.close());
    t.mock.timers.enable({ apis: ["setTimeout"] });
    works = true;
    assert.equal((await ask(claude, [user("call bash {}")])).stopReason, "toolUse");
    const open = () => readdirSync(join(root, "long-tool")).length;

    t.mock.timers.tick(61 * 60_000);
    t.mock.timers.tick(61 * 60_000);
    assert.equal(open(), 1);

    // The run ended without asking the model again.
    works = false;
    t.mock.timers.tick(61 * 60_000);
    assert.equal(open(), 0);
});

test("a result with no answer, a failed start, and a stop before it fail at once and leave nothing", async (t) => {
    const claude = alone("fails");
    const files = () => (existsSync(join(root, "fails")) ? readdirSync(join(root, "fails")) : []);

    t.after(() => claude.close());
    assert.match((await ask(claude, [user("nothing")])).errorMessage!, /ended without an answer/);
    assert.deepEqual(files(), []);

    // Its files cannot be removed: the one who waits hears of the end all the same.
    writeFileSync(log, "");
    const waiting = ask(claude, [user("hang")]);

    await until(() => requests().length > 0, "the request");
    chmodSync(join(root, "fails"), 0o500);
    claude.end(() => true);
    assert.equal((await waiting).stopReason, "error");
    chmodSync(join(root, "fails"), 0o700);
    rmSync(join(root, "fails"), { recursive: true });

    // Its folder cannot be made.
    writeFileSync(join(root, "fails-file"), "");
    const blocked = alone("fails-file");

    writeFileSync(join(root, "fails-file"), "");
    assert.match((await ask(blocked, [user("hello")])).errorMessage!, /ENOTDIR|EEXIST/);
    rmSync(join(root, "fails-file"));
    assert.equal((await ask(blocked, [user("hello")])).stopReason, "stop", "the next one works");
    await blocked.close();

    writeFileSync(log, "");
    const stopped = claude.provider.streamSimple(
        model(),
        normalizeContext({ messages: [user("hello")] }),
        { sessionId: "1", signal: AbortSignal.abort() },
    );

    assert.equal((await stopped.result()).stopReason, "aborted");
    assert.equal(starts().length, 0);
    assert.deepEqual(files(), []);
});

test("thinking of another model, and thinking with no signature, stays out of the history", async (t) => {
    const claude = alone("thinking");

    t.after(() => claude.close());
    const first = await ask(claude, [user("hello")]);
    const unsigned = {
        ...first,
        content: [
            { type: "thinking" as const, thinking: "private" },
            { type: "text" as const, text: "kept" },
        ],
    };
    const other = { ...unsigned, provider: "openai", api: "openai-responses", model: "gpt" };

    for (const answer of [unsigned, other]) {
        claude.end(() => true);
        assert.equal(
            (await ask(claude, [user("hello"), answer, user("go on")])).stopReason,
            "stop",
        );
        const sent = JSON.stringify(noted().at(-1)!.request);

        assert.match(sent, /kept/);
        assert.doesNotMatch(sent, /thinking|private/);
    }
});

test("a Claude Code that changed gives a clear error, not a wrong answer", async (t) => {
    const claude = alone("changed");

    t.after(() => claude.close());
    set("mode", "own-tool");
    const more = await ask(claude, [user("hello")]);

    assert.equal(more.stopReason, "error");
    assert.match(more.errorMessage!, /did not start with Pi's tools alone/);

    set("mode", "");
    const first = await ask(claude, [user("hello")]);

    claude.end(() => true);
    set("mode", "no-history");
    writeFileSync(log, "");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const later = ask(claude, [user("hello"), first, user("what did I say?")]);
    let settled = false;

    void later.finally(() => (settled = true));

    // Real time for the process, and fake minutes for the wait.
    while (!settled) {
        t.mock.timers.tick(5000);
        await pause(100);
    }

    assert.match((await later).errorMessage!, /did not take the conversation so far\. Update/);
    assert.equal(requests().length, 0, "the model was not asked with half of the conversation");
});

test("no process stays when the server ends or is killed", async () => {
    const claude = alone("closed");

    await ask(claude, [user("hello")]);
    assert.equal(running(), 1 + starts().length - 1);
    const { pid } = starts().at(-1)!;

    await claude.close();
    await until(() => !alive(pid), "the process to end with the server");
    assert.equal(existsSync(join(root, "closed")), false);

    writeFileSync(log, "");
    const server = spawn(
        process.execPath,
        [
            "--input-type=module",
            "-e",
            `const { ClaudeCode } = await import(${JSON.stringify(new URL("../src/server/extensions/claude-code/provider.ts", import.meta.url).href)});
             const claude = new ClaudeCode({ dir: ${JSON.stringify(join(root, "killed"))}, env: () => ({ ...process.env }), placeOf: async () => ({ conversation: 1, session: 1, cwd: undefined, running: () => false }), resting: () => 4 });
             await claude.provider.streamSimple(${JSON.stringify(model())}, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }, { sessionId: "1" }).result();
             setInterval(() => {}, 1000);`,
        ],
        { stdio: "inherit" },
    );

    await until(() => requests().length > 0, "its process");
    assert.equal(running(), 1);
    server.kill("SIGKILL");
    await until(() => running() === 0, "the process to end after the crash");
});
