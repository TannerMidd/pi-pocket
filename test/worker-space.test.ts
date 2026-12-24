import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../src/server/app.ts";
import { scanWorktreeInventory } from "../src/server/worktree-inventory.ts";
import { lowDiskLimit } from "../src/server/worker-space.ts";
import type { WorktreeStorageFsOps } from "../src/server/worktree-storage.ts";
import { owner, say, scriptedModel, until } from "./helpers.ts";
import { gitIn, initWorktreeRepo, makeTempDir, openWorktreeApp } from "./worktree-helpers.ts";

const HOUR = 60 * 60 * 1000;
const GB = 1024 ** 3;
const MODEL = { model: { provider: "faux", modelId: "faux-1" } };

async function setup(t: TestContext, worktreeFsOps?: WorktreeStorageFsOps) {
    const base = makeTempDir(t, "pp-ws-");
    const repo = initWorktreeRepo(join(base, "repo"), {
        ".gitignore": "ignored/\n",
        "app.ts": "export const v = 1;\n",
    });
    const clock = { ahead: 0 };
    const app = await openWorktreeApp(t, {
        dataDir: join(base, "data"),
        defaultCwd: repo,
        provider: scriptedModel().provider,
        now: () => Date.now() + clock.ahead,
        finishedGo: true,
        ...(worktreeFsOps === undefined ? {} : { worktreeFsOps }),
    });
    const lead = await app.commands.createSession(owner(app), { cwd: repo, title: "Lead" }, MODEL);

    await say(app, lead.id, "ready");

    const worker = async (title: string, worktree = true) => {
        const started = await app.linkedSessions.start(
            lead.id,
            { title, message: `do ${title}`, worktree },
            title,
        );

        await idle(app, started.session);

        return started;
    };

    /** Let hours go by, for the timers too. */
    const wait = (hours: number) => {
        clock.ahead += hours * HOUR;
        app.sessionCleanup.autoWorktreeCleanup.rescheduleCompletionReleases();
    };

    return { base, repo, app, lead, worker, wait };
}

const idle = (app: PocketApp, id: ConversationId) =>
    until(() => !app.isBusy(id) && !app.linkedSessions.hasPendingReport(id), "worker idle");

/** What a command of the session gives. */
async function run(app: PocketApp, id: ConversationId, command: string): Promise<string> {
    let output = "";
    const result = await app
        .envFor(id)
        .exec(
            command,
            { onOutput: (_stream: unknown, chunk: unknown) => (output += String(chunk)) } as never,
            { abortSignal: undefined } as never,
        );

    void result;

    return output.trim();
}

const envOf = (app: PocketApp, id: ConversationId, cwd: string) =>
    app.workerSpace.env({ conversationId: Number(id), command: "", cwd });

const handoffOf = (app: PocketApp, id: ConversationId) =>
    app.sessionMeta(id)?.worktreeReleaseHandoff;

const finished = (app: PocketApp, id: ConversationId) =>
    until(() => handoffOf(app, id)?.trigger === "report", "its time started");

test("a worker's commands get its scratch folder, and those of a person's session do not", async (t) => {
    const { app, lead, worker, repo } = await setup(t);
    const { session } = await worker("env");
    const scratch = join(app.canonicalDataDir, "scratch", String(session));
    const env = await envOf(app, session, repo);

    assert.equal(env?.["PI_POCKET_SCRATCH"], scratch);
    assert.equal(env?.["CARGO_TARGET_DIR"], join(scratch, "target"));
    assert.ok(existsSync(join(scratch, "t")));
    // A socket below a longer folder could have too long a path.
    assert.equal(
        env?.["TMPDIR"],
        process.platform !== "win32" && join(scratch, "t").length > 60
            ? undefined
            : join(scratch, "t"),
    );
    assert.equal(await envOf(app, lead.id, repo), undefined);

    if (process.platform !== "win32") {
        await run(app, session, 'printf %s "$PI_POCKET_SCRATCH" > "$PI_POCKET_SCRATCH/said"');
        assert.equal(readFileSync(join(scratch, "said"), "utf8"), scratch);
    }
});

test("a worker that reported goes by itself after its time, and new work brings its folder back", async (t) => {
    const { app, lead, worker, wait } = await setup(t);
    const { session, address } = await worker("done");
    const { path, branch } = app.sessionMeta(session)!.worktree!;

    await finished(app, session);
    writeFileSync(join(path, "left.ts"), "left\n");
    mkdirSync(join(path, "ignored"));
    await envOf(app, session, path);
    const scratch = app.workerSpace.folder(session);

    writeFileSync(join(scratch, "big"), "x".repeat(10_000));

    wait(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(existsSync(path), "it has 2 hours");

    wait(1.1);
    await until(() => app.sessionMeta(session)?.worktreeReleased?.branchWork !== undefined, "gone");
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(scratch), false);
    assert.notEqual(app.sessionMeta(session)?.archived, true);

    // Its lead sends more work: the folder is back, with what was not committed.
    await app.linkedSessions.send(lead.id, { to: address, message: "more" }, "more-1");
    await idle(app, session);
    assert.equal(app.sessionMeta(session)?.worktreeReleased, undefined);
    assert.equal(app.sessionMeta(session)?.worktree?.path, path);
    assert.equal(readFileSync(join(path, "left.ts"), "utf8"), "left\n");
    assert.equal(gitIn(path, "branch", "--show-current"), branch);
    await finished(app, session);
});

test("a worker whose merged branch went gets it back too", async (t) => {
    const { app, worker, wait } = await setup(t);
    const { session } = await worker("merged");
    const { path, branch } = app.sessionMeta(session)!.worktree!;

    await finished(app, session);
    wait(2.1);
    await until(() => app.sessionMeta(session)?.worktreeReleased?.branchWork === "gone", "gone");
    await say(app, session, "again");
    assert.equal(gitIn(path, "branch", "--show-current"), branch);
});

test("new work takes the time away, and a person's own message ends the rule", async (t) => {
    const { app, lead, worker, wait } = await setup(t);
    const { session, address } = await worker("asked");

    await finished(app, session);
    const first = handoffOf(app, session)!.token;

    await app.linkedSessions.send(lead.id, { to: address, message: "more" }, "more-1");
    await idle(app, session);
    await until(() => ![undefined, first].includes(handoffOf(app, session)?.token), "a new time");

    await say(app, session, "a person asks");
    await idle(app, session);
    assert.equal(await app.linkedSessions.finished(session), undefined);
    wait(5);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(app.sessionMeta(session)?.worktree !== undefined);
});

test("a scratch folder waits for the program that uses it, and keeps a clone with work of its own", async (t) => {
    const { app, repo, worker, wait } = await setup(t);
    const { session } = await worker("shared", false);

    await envOf(app, session, repo);
    const scratch = app.workerSpace.folder(session);

    gitIn(scratch, "clone", "-q", repo, "pushed");
    gitIn(scratch, "clone", "-q", repo, "unpushed");
    writeFileSync(join(scratch, "unpushed", "new.ts"), "only here\n");
    writeFileSync(join(scratch, "copy"), "x");

    await app.workerSpace.sweep();
    assert.ok(existsSync(join(scratch, "copy")), "its time did not end");
    wait(3);

    if (process.platform !== "win32") {
        const user = spawn("sleep", ["60"], { cwd: join(scratch, "pushed"), stdio: "ignore" });

        t.after(() => user.kill());
        await new Promise((resolve) => user.once("spawn", resolve));
        await app.workerSpace.sweep();
        assert.ok(existsSync(join(scratch, "copy")), "a program uses it");
        user.kill();
        await new Promise((resolve) => user.once("exit", resolve));
    }

    await app.workerSpace.sweep();
    assert.equal(existsSync(join(scratch, "copy")), false);
    assert.equal(existsSync(join(scratch, "pushed")), false);
    assert.ok(existsSync(join(scratch, "unpushed", "new.ts")));

    const { folders } = await scanWorktreeInventory(app);
    const line = folders.find((folder) => folder.kind === "scratch");

    assert.match(line?.protectedReason ?? "", /unpushed has work that is on no remote/);
    assert.ok(line!.bytes! > 0);

    gitIn(join(scratch, "unpushed"), "clean", "-qfd");
    await app.workerSpace.sweep(true);
    assert.equal(existsSync(scratch), false);
});

test("the owner and the lead hear once that the disk is almost full, and Clean up now takes finished workers", async (t) => {
    const disk = { free: 100 * GB };
    const { app, lead, worker } = await setup(t, {
        statfsSync: () => ({
            bsize: 4096n,
            bavail: BigInt(Math.floor(disk.free / 4096)),
            blocks: BigInt((228 * GB) / 4096),
        }),
    });
    const { session } = await worker("big");
    const { path } = app.sessionMeta(session)!.worktree!;

    await finished(app, session);
    await envOf(app, session, path);
    writeFileSync(join(app.workerSpace.folder(session), "big"), Buffer.alloc(3_000_000, 1));
    const me = owner(app).id;

    await app.workerSpace.sweep();
    assert.equal(await app.workerSpace.notice(me), undefined);

    disk.free = 12 * GB;
    await app.workerSpace.sweep();
    await app.workerSpace.sweep();
    const notice = await app.workerSpace.notice(me);

    assert.equal(notice?.free, 12 * GB);
    assert.equal(notice?.largest[0]?.title, "big");
    assert.ok(notice!.largest[0]!.bytes >= 3_000_000);
    assert.equal(notice?.finished.count, 1);
    const notes = async () =>
        JSON.stringify(await app.transcripts.history(lead.id, Number.MAX_SAFE_INTEGER)).split(
            "the disk is almost full",
        ).length - 1;

    // Its report may still run there.
    await until(async () => (await notes()) > 0, "the note to the lead");
    assert.equal(await notes(), 1);

    const line = (await scanWorktreeInventory(app)).folders.find((folder) => folder.path === path);

    assert.ok(line!.scratchBytes! >= 3_000_000 && line!.bytes! > line!.scratchBytes!);

    await app.workerSpace.cleanNow(me);
    await until(() => !existsSync(path), "gone at once");
    await until(() => !existsSync(app.workerSpace.folder(session)), "with its scratch folder");

    await app.workerSpace.closeNotice(me);
    assert.equal(await app.workerSpace.notice(me), undefined);
    disk.free = 100 * GB;
    await app.workerSpace.sweep();
    disk.free = 12 * GB;
    await app.workerSpace.sweep();
    assert.ok(await app.workerSpace.notice(me), "it comes again after the disk had room");
    assert.deepEqual(
        [20, 228, 4000].map((size) => lowDiskLimit(size * GB) / GB),
        [5, 22.8, 50],
    );
});
