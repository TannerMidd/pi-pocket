// A worker is finished once none of its background jobs runs, and Pi Pocket closes all else that it left running, but
// never a program of someone else.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../src/server/app.ts";
import type { Program } from "../src/server/processes.ts";
import { follow, programsOf, type Ran } from "../src/server/worker-programs.ts";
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

test("a server that a worker started is closed when nothing else of it runs, and one of the lead stays", async (t) => {
    const { app, lead, worker } = await setup(t);
    const id = await worker("Worker");
    const start = (session: ConversationId, server: boolean) =>
        app.background.start(session, { command: "sleep 600", server, requestedBy: owner(app).id });
    const server = await start(id, true);
    const job = await start(id, false);
    const leads = await start(lead, true);
    const running = async (session: ConversationId) =>
        (await app.background.list(session))
            .filter(({ status }) => status === "running")
            .map((each) => each.id);

    await say(app, id, "finished now");
    await say(app, lead, "ready");
    assert.deepEqual((await running(id)).sort(), [server.id, job.id].sort());
    assert.equal(await reports(app, lead, "finished now"), 0);

    const before = (await modelTexts(app, id)).length;

    await app.background.stop(id, job.id);
    await until(async () => (await reports(app, lead, "finished now")) === 1, "the report");
    assert.deepEqual(await running(id), []);
    assert.ok(windows || !alive(-server.pid), "nothing of the server runs");
    assert.deepEqual(await running(lead), [leads.id]);
    assert.equal((await modelTexts(app, id)).length, before, "it does not wake the worker");
    await app.background.stop(lead, leads.id);
});

test("a server stays while a job that ended is still to wake its worker, and is closed after that", async (t) => {
    let server = 0;
    let woken: boolean | undefined;
    const { base, app, lead, worker } = await setup(t, (request) => {
        const job = lastText(request as never).text.includes("the-job");

        if (job) {
            woken = alive(server);
        }

        return fauxAssistantMessage([fauxText(job ? "used it" : "ready")]);
    });
    const id = await worker("Worker");
    const go = join(base, "go");
    const requestedBy = owner(app).id;

    server = (await app.background.start(id, { command: "sleep 600", server: true, requestedBy }))
        .pid;
    await app.background.start(id, {
        command: `until [ -e '${go}' ]; do sleep 0.1; done; echo the-job`,
        notify: true,
        requestedBy,
    });
    writeFileSync(go, "");
    await until(async () => (await reports(app, lead, "used it")) === 1, "the report");
    assert.equal(woken, true, "the server runs when the job wakes the worker");
    assert.ok(!alive(server), "nothing of the server runs");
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

test("a program with no parent, a session of its own, and no environment is closed, and another one like it stays", async (t) => {
    const { base, app, worker } = await setup(t);
    const id = await worker("Worker");
    const script = join(base, "launch.mjs");
    const file = join(base, "launched");
    const { SystemRoot } = process.env;
    const options = {
        detached: true,
        stdio: "ignore",
        env: { ...(windows ? { SystemRoot } : {}) },
    };
    const code = ["-e", "setInterval(() => {}, 1000)"];

    writeFileSync(
        script,
        `import { spawn } from "node:child_process";
        import { writeFileSync } from "node:fs";
        const child = spawn(process.execPath, ${JSON.stringify(code)}, ${JSON.stringify(options)});
        child.unref();
        setTimeout(() => { writeFileSync(process.argv[2], String(child.pid)); process.exit(); }, 3000);`,
    );
    const other = spawn(process.execPath, code, options as never).pid!;
    const slashes = (path: string) => `"${path.replaceAll("\\", "/")}"`;
    const [pid] = await runIn(app, id, `node ${slashes(script)} ${slashes(file)}; true`, file);

    assert.ok(alive(pid!));
    // The same from a background job, whose end finishes the worker.
    await app.background.start(id, {
        command: `node ${slashes(script)} ${slashes(`${file}-job`)}; true`,
        notify: false,
        requestedBy: owner(app).id,
    });
    await until(() => existsSync(`${file}-job`) && !app.hasRunningBackground(id), "the job ended");
    const ofJob = Number(readFileSync(`${file}-job`, "utf8"));

    t.after(() => {
        for (const each of [pid!, ofJob, other]) {
            if (alive(each)) {
                process.kill(each, "SIGKILL");
            }
        }
    });
    await until(() => !alive(pid!) && !alive(ofJob), "the programs closed");
    assert.ok(alive(other));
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

test("what a command starts is known by its parent, also when that ended before the next look", () => {
    const now = Date.now();
    const row = (pid: number, parent: number, start: number) => ({ pid, parent, start });
    const ran: Ran[] = [{ pid: 7, at: now - 5000 }];
    const [script, child, other] = [row(8, 7, now - 4000), row(9, 8, now - 3000), row(20, 2, now)];

    // Its number was another's before, whose child is no part of it.
    follow([row(7, 1, now - 5000), script, child, other, row(21, 7, now - 60_000)], ran);
    assert.deepEqual(
        ran.map(({ pid }) => pid),
        [7, 8, 9],
    );
    follow([row(7, 1, now - 5000), child, other], ran);
    assert.deepEqual(
        ran.map(({ ended }) => ended !== undefined),
        [false, true, false],
    );

    const program = (pid: number, parent: number, start: number): Program => ({
        ...row(pid, parent, start),
        group: pid,
        leads: true,
        command: "x",
        env: "",
    });
    const found = (platform: NodeJS.Platform) =>
        programsOf(
            // 10 came after the last look at its parent 8.
            [program(9, 1, now - 3000), program(10, 8, now - 2000), program(20, 1, now)],
            { folder: "/data/scratch/40", ran },
            [],
            platform,
        ).map(({ pid }) => pid);

    assert.deepEqual(found("darwin"), [9]);
    assert.deepEqual(found("linux"), [9]);
    assert.deepEqual(found("win32"), [9, 10]);
});

test("a program that got the number of one that ended is not the worker's, nor what it starts", () => {
    const now = Date.now();
    const program = (pid: number, parent: number, start: number): Program => ({
        pid,
        parent,
        start,
        group: pid,
        leads: true,
        command: "x",
        env: "",
    });
    const saw = (): Ran[] => [
        { pid: 7, at: now - 90_000, ended: now - 80_000 },
        { pid: 8, at: now - 85_000, seen: true },
    ];
    // Between two commands, 8 ended, and another program got its number.
    const all = [
        program(8, 1, now - 50_000),
        { ...program(9, 8, now - 40_000), group: 8 },
        program(10, 8, now - 30_000),
    ];
    const ran = saw();

    follow(all, ran);
    assert.deepEqual(
        ran.map(({ pid }) => pid),
        [7, 8],
    );

    for (const platform of ["darwin", "linux", "win32"] as const) {
        for (const known of [ran, saw()]) {
            const worker = { folder: "/data/scratch/40", ran: known };

            assert.deepEqual(programsOf(all, worker, [], platform), [], platform);
        }
    }

    // No look saw 8 for a moment, and then its number was used again at once.
    const quick: Ran[] = [{ pid: 8, at: now - 85_000, ended: now - 50_500, seen: true }];

    follow(all, quick);
    assert.equal(quick.length, 1);
});
