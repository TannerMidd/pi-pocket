import {
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { dirname, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { BackgroundDoc } from "../src/server/docs.ts";
import {
    BACKGROUND_MARKER,
    LinuxTable,
    PosixProcesses,
    taskProcesses,
    type TaskRef,
} from "../src/server/processes.ts";

after(cleanUp);

const mount = "23 19 0:21 / /proc rw - proc proc rw";

function fixture(t: TestContext, boot = "synthetic-boot") {
    const proc = mkdtempSync(join(root, "proc-"));

    const write = (name: string, text: string) => {
        const path = join(proc, name);

        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
    };

    const task = { pid: 101, startTicks: 11, boot, files: "", startedAt: 0, marker: "synthetic" };

    const member = (
        pid: number,
        state = "Z",
        group = 101,
        session = 101,
        start = 12,
        threads = 1,
    ) => {
        const fields = Array<string>(22).fill("0");

        fields[0] = state;
        fields[2] = String(group);
        fields[3] = String(session);
        fields[17] = String(threads);
        fields[19] = String(start);
        write(`${pid}/stat`, `${pid} (fixture) ${fields.join(" ")}\n`);
    };

    write("self/mountinfo", mount);
    write("self/status", `NSpid:\t${process.pid}\n`);
    write("sys/kernel/random/boot_id", boot);
    write("stat", "processes 25\n");
    let clock = 0;

    const next = () => {
        clock += 2000;
    };

    const table = new LinuxTable(proc, () => clock);
    const backend = new PosixProcesses(table);
    const calls = t.mock.method(process, "kill", () => true);

    const members = () => {
        next();

        return backend.members(task, true);
    };

    return { write, member, task, table, backend, members, calls, next };
}

test("a positive group probe distinguishes zombies, executable members, and missing evidence", async (t) => {
    const { write, member, task, backend, members, calls } = fixture(t);

    assert.equal(await members(), undefined, "no observed member");
    member(102);
    assert.deepEqual(await members(), [], "unreaped child without its launcher");
    assert.equal(await backend.members({ ...task, startTicks: undefined }, true), undefined);
    assert.equal(await backend.members({ ...task, boot: undefined }, true), undefined);
    member(103, "X");
    assert.deepEqual(await members(), []);
    member(103, "S");
    assert.equal(await members(), undefined, "unmarked executable child");
    write("103/environ", `${BACKGROUND_MARKER}=${task.marker}\0`);
    assert.deepEqual(await members(), [103], "the zombie is not a live member");
    member(103, "Z", 101, 101, 13, 2);
    assert.equal(await members(), undefined, "the zombie thread leader has siblings");
    member(103, "S", 103);
    assert.equal(await members(), undefined, "an executable process could join from this session");
    member(103);
    member(101, "Z", 101, 101, 99);
    assert.equal(await members(), undefined, "a reused launcher contradicts the recorded identity");
    await backend.killSpawned(task);
    assert.ok(calls.mock.calls.every(({ arguments: [, signal] }) => signal === 0));
    member(101, "Z", 101, 101, task.startTicks);
    assert.deepEqual(await members(), [], "verified zombie launcher");
    write("222/stat", "truncated");
    assert.equal(await members(), undefined, "a partial stat could hide a live member");
    member(222, "S", 222, 222);
    write("223/other", "");
    assert.equal(await members(), undefined, "an unreadable stat is not absence");
});

test("a child without the marker counts by the session of its job", async (t) => {
    const { member, task, backend, next } = fixture(t);
    const boot = Date.now() - uptime() * 1000;
    const exited = { ...task, exitedAt: boot + 120 };

    // As `env -i sleep 600 &` leaves it.
    member(103, "S");
    member(104, "S", 104);
    member(105, "S", 105, 105);
    next();
    assert.deepEqual(await backend.members(exited, true), [103]);
    assert.deepEqual(await backend.left(exited), [104]);
    assert.equal(await backend.members(task, true), undefined, "nothing says when its job ended");
    member(103, "S", 101, 101, 5000);
    member(104, "S", 104, 101, 5000);
    next();
    assert.equal(await backend.members(exited, true), undefined, "from after its job");
});

test("a failed census delays another scan; absence is never cached", (t) => {
    const { write, member, table, task, next } = fixture(t);
    const stats = t.mock.method(table, "stat");

    member(102);
    assert.equal(table.zombiesOnly(task), true);
    write("222/stat", "incomplete");
    assert.equal(table.zombiesOnly(task), false, "never reuse a successful observation");
    member(222, "S", 222, 222);
    const reads = stats.mock.callCount();

    for (let i = 0; i < 8; i++) {
        assert.equal(table.zombiesOnly(task), false);
    }

    assert.equal(stats.mock.callCount(), reads, "no census during the rejection cooldown");
    next();
    assert.equal(table.zombiesOnly(task), true, "fresh evidence after the cooldown");
});

test("a count or a promptly reaped group does not need the zombie census", async (t) => {
    const { member, task, backend, table, members, calls } = fixture(t);
    const census = t.mock.method(table, "zombiesOnly");

    member(102);
    assert.equal(backend.aliveSync(task), false);
    calls.mock.mockImplementationOnce(() => {
        throw Object.assign(new Error(), { code: "ESRCH" });
    }, calls.mock.callCount() + 1);
    assert.deepEqual(await members(), []);
    assert.equal(census.mock.callCount(), 0);
});

test("zombie evidence requires full visibility and a stable fork count", async (t) => {
    const { write, member, table, members } = fixture(t);

    member(102);
    write("self/mountinfo", `${mount},hidepid=invisible`);
    assert.equal(await members(), undefined);
    write("self/mountinfo", `${mount}\n24 23 0:22 / /proc/202 rw - tmpfs tmpfs rw`);
    assert.equal(await members(), undefined);
    write("self/mountinfo", mount);
    write("self/status", `NSpid:\t9999\t${process.pid}\n`);
    assert.equal(await members(), undefined);
    write("self/status", `NSpid:\t${process.pid}\n`);
    write("stat", "unavailable");
    assert.equal(await members(), undefined);
    write("stat", "processes 25\n");
    const stat = table.stat.bind(table);
    let seen = 0;

    t.mock.method(table, "stat", (pid: number) => {
        if (pid === 102 && ++seen === 2) {
            // This child starts after readdir, before the confirming scan reads its zombie witness.
            member(103, "S");
            write("stat", "processes 26\n");
        }

        return stat(pid);
    });
    assert.equal(await members(), undefined, "turnover can hide a newly born member");
    assert.ok(seen >= 2);
    member(103);
    assert.deepEqual(await members(), [], "a later complete observation succeeds");
    t.mock.method(table, "stat", (pid: number) => {
        if (pid === 102 && ++seen === 2) {
            write("self/mountinfo", `${mount},hidepid=invisible`);
        }

        return stat(pid);
    });
    seen = 0;
    assert.equal(await members(), undefined, "visibility changed during the confirming scan");
});

test(
    "a zombie-only command completes, but its tracked daemon or an unknown scan blocks replacement",
    { skip: process.platform !== "linux" },
    async (t) => {
        const app = await openApp(scriptedModel());

        t.after(() => app.close());
        app.background.timing = { look: 40, starting: 2000, grace: 100, sweep: 60_000 };
        const id = await newSession(app);
        const { write, member, backend, task, next } = fixture(t, taskProcesses().boot);
        const proto = PosixProcesses.prototype;
        let firstMarker: string | undefined;
        const spawn = t.mock.method(
            proto,
            "spawn",
            async (_script: string, _cwd: string, env: NodeJS.ProcessEnv, ref: TaskRef) => {
                writeFileSync(env.PI_POCKET_BACKGROUND_EXIT!, "7 0\n");

                if (ref.marker !== firstMarker && firstMarker !== undefined) {
                    member(302, "Z", 301, 301, 92);

                    return { pid: 301, start: 91 };
                }

                firstMarker = ref.marker;
                member(102);
                member(201, "S", 201, 201);
                write("201/environ", `${BACKGROUND_MARKER}=${ref.marker}\0`);

                return { pid: task.pid, start: task.startTicks };
            },
        );

        t.mock.method(proto, "members", backend.members.bind(backend));
        t.mock.method(proto, "left", backend.left.bind(backend));
        const request = {
            command: "synthetic",
            requestedBy: owner(app).id,
            notify: false,
            key: "launch",
        };
        const first = await app.background.start(id, request);
        const row = async () =>
            (await app.harness.snapshot(BackgroundDoc, id, context))?.items[first.id];

        await until(
            async () => (await row())?.status === "exited",
            "the wrapper exit receipt and zombie-only group",
        );
        assert.equal((await row())?.code, 7);
        assert.equal((await row())?.processAlive, true);
        assert.deepEqual((await row())?.left, [201]);
        const resume = {
            ...request,
            key: "resume",
            expectedAttempt: first.id,
            jobId: first.jobId!,
        };

        await assert.rejects(app.background.start(id, resume), { status: 409 });
        member(201, "Z", 201, 201, 12, 2);
        await assert.rejects(app.background.start(id, resume), { status: 409 });
        member(201, "Z", 201, 201);
        write("stat", "unavailable");
        next();
        app.background.sizes.keepEnded = 0;
        await app.background.sweep();
        assert.equal(
            (await app.background.start(id, request)).id,
            first.id,
            "retained replay uses the receipt",
        );
        await assert.rejects(app.background.start(id, resume), { status: 409 });
        assert.equal(spawn.mock.callCount(), 1);
        write("stat", "processes 25\n");
        next();
        const second = await app.background.start(id, resume);

        assert.equal(second.resumedFrom, first.id);
        assert.notEqual(second.id, first.id);
        await assert.rejects(app.background.start(id, { ...resume, key: "stale" }), {
            status: 409,
        });
        await app.background.sweep();
        await assert.rejects(app.background.start(id, request), { status: 410 });
        assert.equal(spawn.mock.callCount(), 2, "only the two authorized launches ran");
    },
);

test("a task's CPU time adds its group's and its descendants' own and reaped children's, in seconds", async (t) => {
    const { write, task, backend } = fixture(t);

    const stat = (pid: number, times: number[], group = 101, parent = 101, start = 12) => {
        const fields = Array<string>(22).fill("0");

        fields[0] = "S";
        fields[1] = String(parent);
        fields[2] = String(group);
        fields[3] = "101";
        fields[17] = "1";
        fields[19] = String(start);
        // utime, stime, cutime, cstime: fields 14 to 17 of the line.
        fields.splice(11, 4, ...times.map(String));
        write(`${pid}/stat`, `${pid} (fixture) ${fields.join(" ")}\n`);
    };

    stat(101, [100, 50, 0, 0], 101, 1, task.startTicks);
    stat(102, [30, 20, 40, 10]);
    // A command in a group of its own, as `timeout` makes, and its child.
    stat(104, [200, 0, 0, 0], 104, 102);
    stat(105, [50, 0, 0, 0], 104, 104);
    stat(103, [500, 0, 0, 0], 999, 1);
    assert.equal(await backend.cpu(task), 5, "a process that is not the task's does not count");
    stat(101, [100, 50, 0, 0], 101, 1, 99);
    assert.equal(await backend.cpu(task), undefined, "a group whose leader is not the task's");
});
