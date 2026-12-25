// Each agent at work has a process of its own: one that hangs, is killed, or works hard holds only itself.
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    cleanUp,
    context,
    home,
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
import childProcess, { ChildProcess, spawn } from "node:child_process";
import {
    chmodSync,
    existsSync,
    linkSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, afterEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { withCancel } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { AGENT_LIMITS, AgentProcesses, killLeft, toolRunner } from "../src/server/agent-process.ts";
import { FolderWaits, untilAborted } from "../src/server/folder-waits.ts";

void home;
const failure = (code: string) => Object.assign(new Error(`spawn ${code}`), { code });
const windows = process.platform === "win32";
const limits = { ...AGENT_LIMITS };
const folder = realpathSync(work);
const lines: string[] = [];
const processes = new AgentProcesses(join(root, "own"), (line) => lines.push(line));

/** What the scripted model answers the newest message with. */
let next: (asked: string) => ReturnType<typeof fauxAssistantMessage> | undefined = () => undefined;
const app = await openApp(
    scriptedModel((asked) => {
        const last = JSON.stringify(asked.messages.at(-1));

        return next(last) ?? fauxAssistantMessage([fauxText("ok")]);
    }),
);

const alive = (pid: number) => {
    try {
        return process.kill(pid, 0);
    } catch {
        return false;
    }
};

const edit = (path: string, oldText: string, newText: string) => ({
    path,
    edits: [{ oldText, newText }],
});

afterEach(() => {
    Object.assign(AGENT_LIMITS, limits);
});

after(async () => {
    await processes.close();
    await app.close();
    cleanUp();
});

test("commands and file calls of an agent run in its own process, which another agent does not share", async () => {
    const [one, two] = [processes.env(1, folder), processes.env(2, folder)];

    const parent = async (env: typeof one) => {
        let out = "";
        const ran = await env.exec(
            "echo $PPID",
            { onOutput: (text) => void (out += text) },
            context,
        );

        assert.deepEqual(ran, { ok: true, value: { exitCode: 0 } });

        return Number(out);
    };

    if (!windows) {
        const [first, second] = [await parent(one), await parent(two)];

        assert.notEqual(first, process.pid);
        assert.notEqual(first, second);
        assert.equal(await parent(one), first, "the same one for the next call");
        assert.deepEqual([...processes.pids].sort(), [first, second].sort());
    }

    const file = join(folder, "text.txt");

    assert.equal((await one.writeFile(file, "a\nb\n", context)).ok, true);
    assert.deepEqual(await two.readTextFile(file, context), { ok: true, value: "a\nb\n" });
    const missing = await one.readTextFile(join(folder, "none"), context);

    assert.equal(missing.ok, false);
    assert.equal(!missing.ok && missing.error.code, "not_found");
    const opened = await one.openTextLineReader(file, context);

    assert.ok(opened.ok);
    const line = await opened.value.readLine(context);

    assert.ok(line.ok);
    assert.match(JSON.stringify(line.value), /a/);
    await opened.value.close(context);
});

test("a write replaces the file in one step, and keeps its mode, links, and second names", async (t) => {
    if (windows) {
        t.skip("modes and links as POSIX has them");

        return;
    }

    const env = processes.env(1, folder);
    const dir = join(folder, "whole");
    const [script, link, twin, second] = ["script.sh", "link.sh", "twin", "second"].map((name) =>
        join(dir, name),
    ) as [string, string, string, string];

    mkdirSync(dir);
    writeFileSync(script, "old");
    chmodSync(script, 0o755);
    symlinkSync(script, link);
    writeFileSync(twin, "old");
    linkSync(twin, second);
    const { ino } = statSync(script);

    assert.equal((await env.writeFile(link, "new", context)).ok, true);
    assert.equal((await env.writeFile(twin, "new", context)).ok, true);
    assert.equal(readFileSync(script, "utf8"), "new");
    assert.notEqual(statSync(script).ino, ino, "another file took its place");
    assert.equal(statSync(script).mode & 0o777, 0o755);
    assert.equal(readFileSync(second, "utf8"), "new", "in place, for its other name");
    assert.deepEqual(readdirSync(dir).sort(), ["link.sh", "script.sh", "second", "twin"]);
});

test("a killed process ends its commands, and its call says that nobody knows how far it came", async (t) => {
    if (windows) {
        t.skip("signals");

        return;
    }

    const env = processes.env("killed", folder);
    const mark = join(folder, "ran-once");
    const other = processes.env("other", folder);
    const others = other.exec("sleep 1; echo fine", undefined, context);
    let out = "";
    const ran = env.exec(
        `echo x >> ${mark}; echo $PPID $$; sleep 60`,
        { onOutput: (text) => void (out += text) },
        context,
    );

    await until(() => /\d+ \d+/.test(out), "the command");
    const [parent, command] = out.trim().split(" ").map(Number) as [number, number];

    process.kill(parent, "SIGKILL");
    const result = await ran;

    assert.equal(result.ok, false);
    assert.match(!result.ok ? result.error.message : "", /not known if it finished/);
    await until(() => !alive(command), "the command to end");
    // The next call has a new process, and nothing ran again.
    assert.deepEqual(await env.exec("true", undefined, context), {
        ok: true,
        value: { exitCode: 0 },
    });
    assert.equal(readFileSync(mark, "utf8"), "x\n");
    assert.deepEqual(await others, { ok: true, value: { exitCode: 0 } });
});

test("a command that a killed process left is ended, and never another process that has its pid now", async (t) => {
    if (windows) {
        t.skip("process groups");

        return;
    }

    const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });

    child.unref();
    // Heard of long before this one started: the command with this pid is gone.
    await killLeft(child.pid!, Date.now() - 60_000);
    await delay(100);
    assert.equal(alive(child.pid!), true);
    await killLeft(child.pid!, Date.now());
    await until(() => child.signalCode === "SIGKILL", "it to end");
});

test("a process that says nothing is ended, and Stop answers at once while one hangs", async (t) => {
    if (windows) {
        t.skip("signals");

        return;
    }

    const env = processes.env("frozen", folder);

    const frozen = async (of: typeof env) => {
        let out = "";
        const ran = await of.exec(
            "echo $PPID",
            { onOutput: (text) => void (out += text) },
            context,
        );
        const pid = Number(out);

        // Never 0, which is this test's own group.
        assert.ok(ran.ok && pid > 1, JSON.stringify([ran, out]));
        process.kill(pid, "SIGSTOP");

        return pid;
    };

    const stopped = await frozen(env);
    const { context: call, cancel } = withCancel(context);
    const hangs = env.exec("true", undefined, call);

    await delay(100);
    const at = performance.now();

    cancel(new Error("stop"));
    const result = await hangs;

    assert.ok(performance.now() - at < 1000, `${performance.now() - at} ms`);
    assert.equal(!result.ok && result.error.code, "aborted");
    await until(() => !alive(stopped), "the frozen process to be ended");

    AGENT_LIMITS.lookMs = 100;
    const own = new AgentProcesses(join(root, "own-2"), () => {});
    const silent = own.env(1, folder);
    const pid = await frozen(silent);

    AGENT_LIMITS.silentMs = 600;
    const lost = await silent.exec("true", undefined, context);

    assert.match(!lost.ok ? lost.error.message : "", /not known if it finished/);
    await until(() => !alive(pid), "it to be gone");
    await own.close();
});

test("two agents change one file in turns, also after a Stop, until the first really ended", async (t) => {
    const file = join(folder, "shared.txt");
    const run = (id: string, args: object, call = context) =>
        toolRunner(processes.env(id, folder))!("edit", args, call);

    writeFileSync(file, "one\ntwo\nthree\n");
    const [first] = await Promise.all([
        run("a", edit(file, "one", "1")),
        run("b", edit(file, "two", "2")),
        run("a", edit("shared.txt", "three", "3")),
    ]);

    assert.equal(readFileSync(file, "utf8"), "1\n2\n3\n");
    assert.match(JSON.stringify(first), /Successfully replaced/);
    await assert.rejects(run("a", edit(file, "nowhere", "x")), /Could not find/i);

    if (windows) {
        t.skip("signals");

        return;
    }

    // A diff that takes seconds, of a call that was stopped: it keeps the file until its process is gone.
    const big = join(folder, "big.txt");
    const text = Array.from({ length: 60_000 }, (_, each) => `line ${each} of a big file`);

    writeFileSync(big, text.join("\n"));
    AGENT_LIMITS.killMs = 1500;
    const { context: call, cancel } = withCancel(context);
    const changed = text.map((line, each) => (each % 7 === 0 ? `${line}, new` : line)).join("\n");
    const held = run("a", edit(big, text.join("\n"), changed), call);

    await delay(500);
    const at = performance.now();
    const free = processes.lock(realpathSync(big));

    cancel(new Error("stop"));
    await assert.rejects(held, /aborted/);
    assert.ok(performance.now() - at < 1000, "Stop answers at once");
    (await free)();
    assert.ok(performance.now() - at >= 1400, "the file is free once the process ended");
});

test("a new file has one place in the queue through a link to a folder above it", async (t) => {
    if (windows) {
        t.skip("links");

        return;
    }

    const real = join(folder, "real");
    const link = join(folder, "link");

    mkdirSync(real);
    symlinkSync(real, link);
    // Someone else changes it now.
    const release = await processes.lock(join(realpathSync(real), "x", "y", "new.txt"));
    let done = false;
    const written = toolRunner(processes.env("a", folder))!(
        "write",
        { path: join(link, "x", "y", "new.txt"), content: "text" },
        context,
    ).then(() => (done = true));

    await delay(800);
    assert.equal(done, false);
    release();
    await written;
    assert.equal(readFileSync(join(real, "x", "y", "new.txt"), "utf8"), "text");
});

test("two names of one file have one place in the queue", async () => {
    const [one, two] = [join(folder, "name-1.txt"), join(folder, "name-2.txt")];

    writeFileSync(one, "a b\n");
    linkSync(one, two);
    await Promise.all([
        toolRunner(processes.env("a", folder))!("edit", edit(one, "a", "1"), context),
        toolRunner(processes.env("b", folder))!("edit", edit(two, "b", "2"), context),
    ]);
    assert.equal(readFileSync(one, "utf8"), "1 2\n");

    const { dev, ino } = statSync(one, { bigint: true });
    const release = await processes.lock(`file ${dev}:${ino}`);
    let done = false;
    const written = toolRunner(processes.env("b", folder))!(
        "write",
        { path: two, content: "new" },
        context,
    ).then(() => (done = true));

    await delay(500);
    assert.equal(done, false);
    release();
    await written;
});

test("a file stays held while the system does not end its process, and others read why", async (t) => {
    if (windows) {
        t.skip("signals");

        return;
    }

    const file = join(folder, "held.txt");
    const text = Array.from({ length: 60_000 }, (_, each) => `line ${each} of a big file`);
    const changed = text.map((line, each) => (each % 7 === 0 ? `${line}, new` : line)).join("\n");
    const run = (id: string, args: object) =>
        toolRunner(processes.env(id, folder))!("edit", args, context);

    writeFileSync(file, text.join("\n"));
    await processes.env("stays", folder).exec("true", undefined, context);
    const before = new Set(processes.pids);
    const { kill } = ChildProcess.prototype;

    AGENT_LIMITS.exitMs = 400;
    const held = assert.rejects(run("fresh", edit(file, text.join("\n"), changed)), /not known/);

    await until(() => processes.pids.some((pid) => !before.has(pid)), "its process");
    const pid = processes.pids.find((each) => !before.has(each))!;

    await delay(900);

    try {
        // As one in a call to a disk that does not answer: it hangs, and the signal does nothing.
        process.kill(pid, "SIGSTOP");
        ChildProcess.prototype.kill = () => true;
        const waits = assert.rejects(run("stays", edit(file, "line 1 ", "x")), /may still write/);

        await delay(300);
        await processes.end("fresh");
        await held;
        await waits;
        assert.equal(alive(pid), true);
        await assert.rejects(run("stays", edit(file, "line 1 ", "x")), /may still write/);
        assert.match(lines.join("\n"), /does not end the process \d+ of agent fresh, which holds/);
    } finally {
        ChildProcess.prototype.kill = kill;
        process.kill(pid, "SIGKILL");
    }

    await until(() => !alive(pid), "it to end");
    await delay(1200);
    await run("stays", edit(file, "line 1 of", "x of"));
    assert.match(readFileSync(file, "utf8"), /^x of a big file$/m);
});

test("what an earlier server left is gone before work goes on", async (t) => {
    if (windows) {
        t.skip("signals");

        return;
    }

    const data = join(root, "swept data");
    const old = new AgentProcesses(data, () => {});
    let printed = "";
    const lost = old
        .env(1, folder)
        .exec("echo $$ $PPID; sleep 60", { onOutput: (text) => void (printed += text) }, context);

    await until(() => /\d+ \d+/.test(printed), "the command");
    const [command, worker] = printed.trim().split(" ").map(Number);

    // It hangs, so it does not see its server go.
    process.kill(worker!, "SIGSTOP");
    const log: string[] = [];

    await new AgentProcesses(data, (line) => log.push(line)).sweep();
    assert.equal(alive(worker!), false);
    await until(() => !alive(command!), "its command to end");
    assert.match(log.join("\n"), /which an earlier server left/);
    assert.equal((await lost).ok, false);
    await old.close();
});

test("a write in place that is cut off with its process is put back", async (t) => {
    if (windows) {
        t.skip("signals");

        return;
    }

    const dir = join(folder, "cut");
    const path = join(dir, "a.txt");
    const old = "the whole text";
    const more = "x".repeat(80_000_000);
    const env = processes.env("cut", folder);

    mkdirSync(dir);
    writeFileSync(path, old);
    linkSync(path, join(dir, "b.txt"));
    await env.exec("true", undefined, context);
    const written = env.writeFile(path, more, context);

    // In the middle of the write: its copy is there, and the file is not whole.
    await until(
        () =>
            readdirSync(dir).some((name) => name.endsWith(".before")) &&
            statSync(path).size !== old.length,
        "the write",
    );
    await processes.end("cut");
    await written;
    await until(() => readdirSync(dir).length === 2, "the copy to go");
    const { size } = statSync(path);

    // It may have been faster than the end of its process.
    assert.ok(size === more.length || readFileSync(path, "utf8") === old, `${size} bytes`);
});

test("work in the folder of an old process that does not end waits for it, and no other", async (t) => {
    if (windows) {
        t.skip("signals");

        return;
    }

    const [data, there, elsewhere] = ["left-data", "left-project", "left-other"].map((name) =>
        join(realpathSync(root), name),
    ) as [string, string, string];

    mkdirSync(there);
    mkdirSync(elsewhere);
    writeFileSync(join(there, "a.txt"), "old");
    const link = join(elsewhere, "link");

    symlinkSync(there, link);
    const old = new AgentProcesses(data, () => {});

    await old.env(1, there).exec("true", undefined, context);
    const [pid] = old.pids as [number];
    const kill = process.kill.bind(process);
    const held: string[] = [];
    const log: string[] = [];
    const young = new AgentProcesses(
        data,
        (line) => log.push(line),
        async (id, { path, pid: of }, gone, signal) => {
            assert.equal(of, pid);
            held.push(`${id} ${path}`);
            await untilAborted(gone, signal);
        },
    );

    AGENT_LIMITS.leftMs = 200;
    // As one in a call to a disk that does not answer.
    kill(pid, "SIGSTOP");
    process.kill = (each, signal) =>
        each === pid && signal === "SIGKILL" ? true : kill(each, signal);

    try {
        await young.sweep();
        assert.match(log.join("\n"), /does not end the process \d+ .* waits for it/);
        // Reads, and all other folders, go on.
        assert.equal((await young.env(2, there).readTextFile("a.txt", context)).ok, true);
        assert.equal((await young.env(3, elsewhere).exec("true", undefined, context)).ok, true);
        assert.deepEqual(held, []);

        const { context: call, cancel } = withCancel(context);
        // Through a link too.
        const stopped = young.env(4, link).exec("touch ran", undefined, call);
        let done = false;
        const written = toolRunner(young.env(2, elsewhere))!(
            "write",
            { path: join(there, "a.txt"), content: "new" },
            context,
        ).then(() => (done = true));

        await delay(700);
        assert.equal(done, false);
        assert.equal(readFileSync(join(there, "a.txt"), "utf8"), "old");
        assert.deepEqual(held.sort(), [`2 ${there}`, `4 ${there}`]);

        // Stop ends the wait at once, and nothing ran.
        const at = performance.now();

        cancel(new Error("stop"));
        assert.equal((await stopped).ok, false);
        assert.ok(performance.now() - at < 200);
        assert.equal(existsSync(join(there, "ran")), false);
        kill(pid, "SIGKILL");
        await written;
        assert.equal(readFileSync(join(there, "a.txt"), "utf8"), "new");
        assert.deepEqual(readdirSync(join(data, "agent-processes")).length, young.pids.length);
    } finally {
        process.kill = kill;

        if (alive(pid)) {
            kill(pid, "SIGKILL");
        }

        await young.close();
        await old.close();
    }
});

test("an old process whose folders nobody knows holds all of them", async (t) => {
    if (windows) {
        t.skip("signals");

        return;
    }

    for (const damage of ["missing", "damaged", "silent"]) {
        const data = join(realpathSync(root), `unknown-${damage}`);
        const old = new AgentProcesses(data, () => {});

        await old.env(1, folder).exec("true", undefined, context);
        const [pid] = old.pids as [number];
        const note = join(data, "agent-processes", `${pid}.json`);
        const kill = process.kill.bind(process);
        const young = new AgentProcesses(data, () => {});

        await until(() => readFileSync(note, "utf8").includes("real"), "the real path");

        if (damage === "missing") {
            rmSync(note);
        } else if (damage === "damaged") {
            writeFileSync(note, '[{"pa');
        } else {
            // Its folder has no real path that anyone can tell: a loop of links.
            symlinkSync(join(data, "loop"), join(data, "loop"));
            writeFileSync(note, JSON.stringify([{ path: join(data, "loop") }]));
        }

        AGENT_LIMITS.leftMs = 200;
        kill(pid, "SIGSTOP");
        process.kill = (each, signal) =>
            each === pid && signal === "SIGKILL" ? true : kill(each, signal);

        try {
            await young.sweep();
            let done = false;
            const ran = young
                .env(2, realpathSync(root))
                .exec("true", undefined, context)
                .then(({ ok }) => (done = ok));

            await delay(1000);
            assert.equal(done, false, damage);
            kill(pid, "SIGKILL");
            await ran;
            assert.equal(done, true, damage);
        } finally {
            process.kill = kill;

            if (alive(pid)) {
                kill(pid, "SIGKILL");
            }

            await young.close();
            await old.close();
        }
    }
});

test("a session says that it waits for an old process, and nobody can skip that", async () => {
    const waits = new FolderWaits(() => {});
    const id = 7 as unknown as ConversationId;
    const { promise: gone, resolve } = Promise.withResolvers<void>();
    const over = waits.held(id, { path: "/project", pid: 42 }, gone, new AbortController().signal);

    assert.deepEqual(waits.of(id), { path: "/project", reason: "held", pid: 42 });
    assert.equal(waits.skip(id, owner(app)), false);
    resolve();
    await over;
    assert.equal(waits.of(id), undefined);

    const stop = new AbortController();
    const stopped = assert.rejects(
        waits.held(id, { path: "/project", pid: 42 }, new Promise(() => {}), stop.signal),
    );

    stop.abort();
    await stopped;
    assert.equal(waits.of(id), undefined);
});

test("an agent whose process cannot start gets the error, and the others go on", async (t) => {
    const own = new AgentProcesses(join(root, "own-3"), () => {});
    const other = own.env(1, folder).exec("sleep 0.5; echo fine", undefined, context);
    const { spawn: real } = childProcess;

    // As Node does without a file handle to spare (no pipes at all), and without a process to spare.
    for (const code of ["EMFILE", "EAGAIN"]) {
        const failing = t.mock.method(childProcess, "spawn", () => {
            const child = new ChildProcess();

            if (code === "EAGAIN") {
                Object.assign(child, { stdin: new PassThrough(), stdout: new PassThrough() });
            }

            process.nextTick(() => child.emit("error", failure(code)));

            return child;
        });

        syncBuiltinESMExports();

        try {
            const ran = await own.env(2, folder).exec("true", undefined, context);

            assert.match(ran.ok ? "" : ran.error.message, new RegExp(`could not start.*${code}`));
            const read = await own.env(2, folder).readTextFile("a.txt", context);

            assert.match(read.ok ? "" : read.error.message, new RegExp(`could not start.*${code}`));
        } finally {
            failing.mock.restore();
            syncBuiltinESMExports();
        }
    }

    assert.equal(childProcess.spawn, real);
    assert.equal((await other).ok, true);
    // Its next call starts one.
    assert.equal((await own.env(2, folder).exec("true", undefined, context)).ok, true);
    assert.equal(own.pids.length, 2);
    await own.close();
    assert.equal(own.pids.length, 0);
});

test("output without an end costs the server little", async (t) => {
    if (windows) {
        t.skip("no yes");

        return;
    }

    const env = processes.env("loud", folder);
    let bytes = 0;
    let skipped = 0;
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(() => {
        longest = Math.max(longest, performance.now() - last);
        last = performance.now();
    }, 10);

    const ran = await env.exec(
        "yes | head -c 200000000",
        {
            window: { maxBytes: 50_000 } as never,
            onOutput: (text, _context, info) => {
                bytes += text.length;
                skipped += info.skipped?.bytes ?? 0;
            },
        },
        context,
    );

    clearInterval(beat);
    assert.equal(ran.ok, true);
    assert.equal(bytes + skipped, 200_000_000, "each byte is counted");
    assert.ok(bytes < 60_000_000, `${bytes} bytes sent`);
    assert.ok(longest < 500, `${longest} ms`);
});

test("the tools of a session run in its process, and the setting turns that off", async () => {
    const id = await newSession(app);
    const call = (asked: string) =>
        asked.includes("do it")
            ? fauxAssistantMessage(
                  [
                      fauxToolCall("bash", { command: "echo parent $PPID; echo hi > made.txt" }),
                      fauxToolCall("write", { path: "tool.txt", content: "alpha\nbeta\n" }),
                  ],
                  { stopReason: "toolUse" },
              )
            : asked.includes("change it")
              ? fauxAssistantMessage([fauxToolCall("edit", edit("tool.txt", "beta", "gamma"))], {
                    stopReason: "toolUse",
                })
              : undefined;

    next = call;
    await say(app, id, "do it");
    await say(app, id, "change it");
    assert.equal(readFileSync(join(work, "tool.txt"), "utf8"), "alpha\ngamma\n");
    const texts = JSON.stringify(await modelTexts(app, id));

    if (!windows) {
        assert.doesNotMatch(texts, new RegExp(`parent ${process.pid}`));
        assert.equal(app.agentProcesses.pids.length, 1);
    }
});

test("Stop ends a session's command while its process hangs, and the session goes on", async (t) => {
    if (windows) {
        t.skip("signals");

        return;
    }

    const id = await newSession(app);

    next = (asked) =>
        asked.includes("hang")
            ? fauxAssistantMessage(
                  [fauxToolCall("bash", { command: "echo $PPID > pid; sleep 60" })],
                  {
                      stopReason: "toolUse",
                  },
              )
            : undefined;
    const said = say(app, id, "hang").catch(() => {});
    const file = join(work, "pid");

    await until(() => existsSync(file) && readFileSync(file, "utf8") !== "", "the command");
    const pid = Number(readFileSync(file, "utf8"));

    process.kill(pid, "SIGSTOP");
    const at = performance.now();

    await app.commands.abort(id as ConversationId, owner(app));
    await said;
    assert.ok(performance.now() - at < 1500, `${performance.now() - at} ms`);
    await until(() => !alive(pid), "its process to be ended");
    next = () => undefined;
    await say(app, id, "and on");
});

test("the processes and their commands end with the server", async (t) => {
    if (windows) {
        t.skip("signals");

        return;
    }

    const own = new AgentProcesses(join(root, "own-4"), () => {});
    let out = "";
    const ran = own
        .env(1, folder)
        .exec("echo $$; sleep 60", { onOutput: (text) => void (out += text) }, context);

    await until(() => /\d/.test(out), "the command");
    const [pid] = own.pids;

    await own.close();
    await ran;
    assert.equal(alive(pid!), false);
    await until(() => !alive(Number(out)), "the command to end");
});
