// A worker is finished once none of its background jobs runs, and Pi Pocket closes all else that it left running, but
// never a program of someone else.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../src/server/app.ts";
import type { Program } from "../src/server/processes.ts";
import { programsOf } from "../src/server/worker-programs.ts";
import { lastText, modelTexts, loadTools, owner, say, scriptedModel, until } from "./helpers.ts";
import { makeTempDir, openWorktreeApp } from "./worktree-helpers.ts";

const MODEL = { model: { provider: "faux", modelId: "faux-1" } };
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const windows = process.platform === "win32";

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
}

async function setup(t: TestContext, route?: FauxResponseStep) {
    const base = makeTempDir(t, "pp-wp-");
    const app = await openWorktreeApp(t, {
        dataDir: join(base, "data"),
        defaultCwd: base,
        provider: scriptedModel(route).provider,
    });
    const lead = await app.commands.createSession(owner(app), { cwd: base, title: "Lead" }, MODEL);

    await say(app, lead.id, "ready");

    const worker = async (title: string) => {
        const { session } = await app.linkedSessions.start(
            lead.id,
            { title, message: "do it" },
            title,
        );

        await until(
            () => !app.isBusy(session) && !app.linkedSessions.hasPendingReport(session),
            "worker idle",
        );

        return session;
    };

    return { base, app, lead: lead.id, worker };
}

/** Run a command as Pi does in `id`, and give the pids that it wrote in `file`. */
async function runIn(app: PocketApp, id: ConversationId, command: string, file: string) {
    const result = await app.envFor(id).exec(command, undefined, context);

    assert.ok(result.ok, JSON.stringify(result));
    await until(() => existsSync(file) && readFileSync(file, "utf8").trim() !== "", "its pids");

    return readFileSync(file, "utf8").trim().split(/\s+/).map(Number);
}

const reports = async (app: PocketApp, lead: ConversationId, answer: string) =>
    (await modelTexts(app, lead)).filter((text) => text.includes(answer)).length;

test("a worker is not finished while a background job of it runs, and what it says, or its failure, comes after that", async (t) => {
    const { app, lead, worker } = await setup(t, (request) =>
        lastText(request as never).text === "break"
            ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "it broke" })
            : fauxAssistantMessage([fauxText("the last words")]),
    );
    const id = await worker("Worker");
    const job = await app.background.start(id, {
        command: "sleep 600",
        notify: false,
        requestedBy: owner(app).id,
    });

    const before = await reports(app, lead, "finished its run");

    await say(app, id, "talk");
    await say(app, id, "break");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(app.linkedSessions.hasPendingReport(id), true);
    assert.equal(await reports(app, lead, "finished its run"), before);
    assert.equal(await reports(app, lead, "it broke"), 0);

    const [shown] = await app.linkedSessions.list(lead);

    assert.deepEqual([shown?.busy, shown?.left], [false, ["sleep 600"]]);

    await app.background.stop(id, job.id);
    await until(async () => (await reports(app, lead, "it broke")) === 1, "the failure");
    assert.equal(await reports(app, lead, "finished its run"), before + 1);
    assert.ok(windows || !alive(-job.pid), "nothing of the job runs");
    assert.equal(app.linkedSessions.hasPendingReport(id), false);
});

test("a worker cannot be accepted while something that it started runs, and the answer names it", async (t) => {
    const { base, app, lead, worker } = await setup(t);
    const id = await worker("Worker");
    const [{ address: to }] = (await app.linkedSessions.list(lead)) as [{ address: string }];
    const job = await app.background.start(id, {
        command: "sleep 600",
        notify: false,
        requestedBy: owner(app).id,
    });

    await assert.rejects(app.linkedSessions.accept(lead, { to }, "early"), {
        status: 409,
        message: /not finished\. This still runs: `sleep 600`/,
    });
    assert.equal(app.sessionMeta(id)?.worktreeReleaseHandoff, undefined);

    await app.background.stop(id, job.id);

    if (!windows) {
        // What no signal ends, and then a list of programs that cannot be read.
        const [pid] = await runIn(
            app,
            id,
            `sleep 600 >/dev/null 2>&1 & echo $! > ${join(base, "left")}`,
            join(base, "left"),
        );
        const kill = process.kill.bind(process);
        const deaf = t.mock.method(process, "kill", (to: number, signal?: number) =>
            signal === 0 ? kill(to, 0) : true,
        );
        const state = async () => (await app.linkedSessions.list(lead))[0]?.left;

        await say(app, id, "finished now");
        await until(() => app.workerPrograms.stuck.has(id), "it stays");
        assert.deepEqual(await state(), ["sleep 600"]);
        assert.equal(await reports(app, lead, "finished now"), 0);
        await assert.rejects(
            app.linkedSessions.accept(lead, { to }, "left"),
            /This still runs: `sleep 600`/,
        );
        deaf.mock.restore();

        const unread = t.mock.getter(app.agentProcesses, "pids", () => {
            throw new Error("not read");
        });

        await app.linkedSessions.closeLeft(id);
        assert.deepEqual(await state(), []);
        await assert.rejects(app.linkedSessions.accept(lead, { to }, "unread"), /still running/);
        assert.equal(await reports(app, lead, "finished now"), 0);
        unread.mock.restore();
        await app.linkedSessions.closeLeft(id);
        await until(async () => (await reports(app, lead, "finished now")) === 1, "the report");
        assert.equal(alive(pid!), false);
    }

    assert.equal((await app.linkedSessions.accept(lead, { to }, "later")).accepted, true);
});

test("what was left running in a worker's session is closed when it finishes, also by a person, and programs of others stay", async (t) => {
    if (windows) {
        t.skip("shell jobs");

        return;
    }

    const { base, app, lead, worker } = await setup(t);
    const id = await worker("Worker");
    const other = await worker("Other");
    const server = join(base, "server.mjs");

    // One in a group of its own, whose parent ends.
    writeFileSync(
        server,
        `import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
        child.unref();
        writeFileSync(process.argv[2], String(child.pid));`,
    );

    const file = (name: string) => join(base, name);
    const left = (name: string) =>
        `nohup sleep 600 >/dev/null 2>&1 & A=$!; (sleep 600 >/dev/null 2>&1 & echo $! > ${file(`${name}-b`)}); ` +
        `node ${server} ${file(`${name}-c`)}; echo $A $(cat ${file(`${name}-b`)}) $(cat ${file(`${name}-c`)}) > ${file(name)}`;
    const mine = await runIn(app, id, left("mine"), file("mine"));
    const theirs = await runIn(app, other, left("theirs"), file("theirs"));
    const leads = await runIn(app, lead, left("leads"), file("leads"));

    await app.shell.start(id, owner(app), {
        command: `node -e "setInterval(() => {}, 1000)" >/dev/null 2>&1 & sleep 600 >/dev/null 2>&1 & echo $! $(jobs -p) > ${file("person")}`,
        requestId: "person-1",
    });
    await until(() => existsSync(file("person")), "the person's command");
    const person = readFileSync(file("person"), "utf8").trim().split(/\s+/).map(Number);
    const stay = [...theirs, ...leads];

    mine.push(...person);

    t.after(() => {
        for (const pid of [...mine, ...stay]) {
            if (alive(pid)) {
                process.kill(pid, "SIGKILL");
            }
        }
    });
    assert.equal(mine.length, 6);
    assert.ok([...mine, ...stay].every(alive));

    await say(app, id, "finished now");
    await until(() => !mine.some(alive), "its programs closed");
    await until(async () => (await reports(app, lead, "finished now")) === 1, "the report");
    assert.deepEqual(
        stay.map(alive),
        stay.map(() => true),
    );
});

test("a worker is not finished while a subagent of it works", async (t) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { app, lead, worker } = await setup(t, async (request) => {
        const { text } = lastText(request as never);

        if (JSON.stringify(request).includes("You are the subagent")) {
            await held;

            return fauxAssistantMessage([fauxText("helped")]);
        }

        return text === "delegate"
            ? fauxAssistantMessage(
                  [fauxToolCall("subagent", { action: "spawn", name: "helper", message: "Look." })],
                  { stopReason: "toolUse" },
              )
            : fauxAssistantMessage([fauxText("the worker said this")]);
    });

    t.after(release);
    const id = await worker("Worker");

    await loadTools(app, id, "subagent");
    // The model of the lead says the same words: only what Pi Pocket brought it counts.
    const brought = async () =>
        (await modelTexts(app, lead)).filter(
            (text) => text.includes("finished its run") && text.includes("the worker said this"),
        ).length;
    const before = await brought();

    await say(app, id, "delegate");
    assert.ok(
        app.conversationsOf(id).some((each) => app.isBusy(each)),
        "the subagent works",
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await brought(), before);
    assert.equal(app.sessions().find((each) => each.id === Number(id))?.stillRuns, true);
    release();
    await until(async () => (await brought()) > before, "the report after the subagent");
});

test("a program that hides its environment and lost its parent is closed", async (t) => {
    if (process.platform !== "darwin" || !existsSync(CHROME)) {
        t.skip("needs macOS and an app that hides its environment");

        return;
    }

    const { base, app, worker } = await setup(t);
    const id = await worker("Worker");
    const profile = join(app.workerSpace.folder(id), "t", "profile");
    const script = join(base, "browser.mjs");
    const file = join(base, "browser");

    writeFileSync(
        script,
        `import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const child = spawn(${JSON.stringify(CHROME)}, ["--headless=new", "--no-first-run", "--remote-debugging-port=0", "--user-data-dir=${profile}", "about:blank"], { detached: true, stdio: "ignore" });
        child.unref();
        setTimeout(() => { writeFileSync(${JSON.stringify(file)}, String(child.pid)); process.exit(); }, 1500);`,
    );
    const [pid] = await runIn(app, id, `node ${script}`, file);

    t.after(() => {
        if (alive(pid!)) {
            process.kill(pid!, "SIGKILL");
        }
    });
    assert.ok(alive(pid!));
    await say(app, id, "finished now");
    await until(() => !alive(pid!), "the browser closed");
});

test("only a program that is surely the worker's counts", () => {
    const at = 1_000_000;
    const folder = "/data/scratch/40";
    const one = (pid: number, more: Partial<Program>): Program => ({
        pid,
        parent: 1,
        group: pid,
        leads: true,
        start: at + 5000,
        command: "x",
        env: "",
        ...more,
    });
    const found = (all: Program[], platform: NodeJS.Platform) =>
        programsOf(all, { folder, ran: [{ pid: 7, at, ended: at + 10_000 }] }, [90], platform).map(
            ({ pid }) => pid,
        );
    const arg = `browser --user-data-dir=${folder}/t/profile`;

    assert.deepEqual(
        found(
            [
                one(10, { command: arg }),
                one(11, { parent: 10, command: "its child" }),
                one(12, { command: `browser --user-data-dir=${folder}08/t/profile` }),
                one(13, { command: `editor ${folder}/notes.md`, leads: false }),
                one(14, { command: arg, start: at + 60_000 }),
                one(15, { command: arg, parent: 2 }),
                one(16, { env: ` A=1 PI_POCKET_SCRATCH=${folder} B=2`, parent: 2 }),
                one(17, { env: ` PI_POCKET_SCRATCH=${folder}08`, parent: 2 }),
                one(90, { env: ` PI_POCKET_SCRATCH=${folder}` }),
            ],
            "darwin",
        ),
        [10, 16, 11],
    );
    // The group of its command, and the same number used again later.
    assert.deepEqual(found([one(20, { group: 7 }), one(21, { group: 7 })], "linux"), [20, 21]);
    assert.deepEqual(found([one(7, { start: at + 60_000 })], "linux"), []);
    // Windows: what a command started, and a browser whose parent is gone. An editor has the parent that started it.
    assert.deepEqual(
        found(
            [
                one(2, { start: at - 5000 }),
                one(30, { parent: 7 }),
                one(31, { parent: 7, start: at + 60_000 }),
                one(32, { parent: 500, command: `browser "--user-data-dir=${folder}\\t"` }),
                one(33, { parent: 2, command: `editor ${folder}\\notes.md` }),
            ],
            "win32",
        ),
        [30, 32],
    );
});
