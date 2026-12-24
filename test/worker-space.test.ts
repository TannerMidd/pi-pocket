import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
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

async function setup(
    t: TestContext,
    {
        worktreeFsOps,
        before = false,
    }: { worktreeFsOps?: WorktreeStorageFsOps; before?: boolean } = {},
) {
    const base = makeTempDir(t, "pp-ws-");
    const repo = initWorktreeRepo(join(base, "repo"), {
        ".gitignore": "ignored/\n",
        "app.ts": "export const v = 1;\n",
    });
    const clock = { ahead: 0 };
    const dataDir = join(base, "data");

    // The update came after the workers of this test finished, or before.
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, "worktree-finished-since"), String(before ? Date.now() + 1e9 : 1));
    const app = await openWorktreeApp(t, {
        dataDir,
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
    // Its remote goes with the worktree, but the repository has its commits.
    gitIn(path, "clone", "-q", ".", join(scratch, "copy"));
    mkdirSync(join(scratch, "copy", "ignored"));

    wait(1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(existsSync(path), "it has 2 hours");

    wait(1.1);
    await until(
        () => app.sessionMeta(session)?.worktreeReleased?.branchWork !== undefined,
        "gone",
        30_000,
    );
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
        worktreeFsOps: {
            statfsSync: () => ({
                bsize: 4096n,
                bavail: BigInt(Math.floor(disk.free / 4096)),
                blocks: BigInt((228 * GB) / 4096),
            }),
        },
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
    assert.equal(notice?.finished.count, 1);
    assert.ok(notice!.finished.bytes >= 3_000_000);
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

test("a worker that finished before the update goes only after the owner saw the notice of it", async (t) => {
    const { app, worker, wait } = await setup(t, { before: true });
    const cleanup = app.sessionCleanup.autoWorktreeCleanup;
    const me = owner(app).id;
    const [seen, second] = [await worker("old one"), await worker("old two")];
    const paths = [seen, second].map(({ session }) => app.sessionMeta(session)!.worktree!.path);

    await finished(app, seen.session);
    await finished(app, second.session);
    wait(48);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(
        paths.every((path) => existsSync(path)),
        "its time did not start",
    );
    // Clean up now of the disk warning takes only what the owner heard of.
    await cleanup.releaseNow();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(paths.every((path) => existsSync(path)));

    const first = await cleanup.oldReleasesNotice(me);

    assert.deepEqual([first?.goes, first?.unseen], [2, true]);
    assert.ok(first!.bytes > 0);
    const after = await cleanup.sawOldReleases(me);

    assert.deepEqual([after?.goes, after?.unseen], [2, false]);
    assert.ok(Math.abs(after!.at - app.now() - 2 * HOUR) < 60_000, "2 hours from now");
    const { at } = handoffOf(app, seen.session)!;

    await cleanup.sawOldReleases(me);
    assert.equal(handoffOf(app, seen.session)!.at, at, "only once");
    wait(2.1);
    await until(() => paths.every((path) => !existsSync(path)), "both gone");

    const [kept, other] = [await worker("old three"), await worker("old four")];

    await finished(app, kept.session);
    await finished(app, other.session);
    await cleanup.answerOldReleases(me, "keep");
    assert.equal(await cleanup.oldReleasesNotice(me), undefined);
    assert.equal(handoffOf(app, kept.session), undefined);
    assert.match(app.sessionMeta(kept.session)!.worktreeKept!, /You chose to keep it/);
    await cleanup.releaseFinished(kept.session);
    assert.equal(handoffOf(app, kept.session), undefined, "it stays kept");

    const last = await worker("old five");
    const path = app.sessionMeta(last.session)!.worktree!.path;

    await finished(app, last.session);
    await cleanup.answerOldReleases(me, "now");
    await until(() => !existsSync(path), "gone at once");
    assert.ok(app.sessionMeta(other.session)?.worktree !== undefined);
});

test("the clean-up does not go through a link, and takes no folder of a subagent for its worker's", async (t) => {
    const { app, base, repo, worker, wait } = await setup(t);
    const { session } = await worker("linked", false);
    const active = await worker("active", false);
    const other = join(base, "other");
    const scratch = app.workerSpace.folder(session);

    await envOf(app, active.session, repo);
    const used = join(app.workerSpace.folder(active.session), "used");
    const rootOf = app.rootOf.bind(app);

    writeFileSync(used, "x");
    app.rootOf = (id) => (Number(id) === 99_999 ? active.session : rootOf(id));
    mkdirSync(join(app.workerSpace.root, "99999"));
    mkdirSync(join(app.workerSpace.root, `0${String(active.session)}`));
    await app.workerSpace.sweep();
    assert.ok(existsSync(used));
    assert.ok(existsSync(join(app.workerSpace.root, "99999")));

    mkdirSync(other);
    gitIn(base, "clone", "-q", repo, join(other, "unpushed"));
    writeFileSync(join(other, "unpushed", "new.ts"), "only here\n");
    writeFileSync(join(other, "mine"), "x");
    mkdirSync(app.workerSpace.root, { recursive: true });
    symlinkSync(other, scratch, "junction");
    wait(3);
    await app.workerSpace.sweep(true);
    assert.ok(existsSync(join(other, "mine")), "a link in the place of the folder");

    // The helper itself, with a link above what stays.
    spawnSync(
        process.execPath,
        [join(import.meta.dirname, "../src/server/worker-space-helper.js")],
        {
            input: JSON.stringify({
                do: "remove",
                path: scratch,
                keep: [join(scratch, "unpushed")],
                ignored: [join(scratch, "mine")],
            }),
        },
    );
    assert.ok(existsSync(join(other, "mine")));
});

test("a worker that goes on before its saved work is on the branch gets it, or hears where it is", async (t) => {
    const { app, repo, lead, worker, wait } = await setup(t);
    const { session, address } = await worker("saved");
    const { path, branch } = app.sessionMeta(session)!.worktree!;
    const cleanup = app.sessionCleanup.autoWorktreeCleanup;
    const settle = cleanup.settleBranch.bind(cleanup);

    const goes = async () => {
        await finished(app, session);
        cleanup.settleBranch = () => Promise.reject(new Error("the repository does not answer"));
        wait(2.1);
        await until(
            () => app.sessionMeta(session)?.worktreeReleased?.state === "released",
            "gone",
            30_000,
        );
        await cleanup.endRelease(session);
        cleanup.settleBranch = settle;
    };

    await finished(app, session);
    writeFileSync(join(path, "left.ts"), "left\n");
    await goes();
    assert.equal(app.sessionMeta(session)!.worktreeReleased!.branchWork, undefined);
    await app.linkedSessions.send(lead.id, { to: address, message: "more" }, "more-1");
    await idle(app, session);
    assert.equal(readFileSync(join(path, "left.ts"), "utf8"), "left\n");
    assert.equal(app.sessionMeta(session)!.worktreeSaved, undefined);

    // Work that cannot go on top of the branch.
    const tree = gitIn(repo, "rev-parse", "HEAD^{tree}");
    const apart = gitIn(repo, "commit-tree", tree, "-m", "apart");
    const ref = `refs/pocket/saved/${branch.replace("pocket/", "")}-${apart.slice(0, 10)}`;

    await goes();
    gitIn(repo, "update-ref", ref, apart);
    await app.linkedSessions.send(lead.id, { to: address, message: "more" }, "more-2");
    await idle(app, session);
    assert.ok(existsSync(path), "it goes on");
    assert.ok(app.sessionMeta(session)!.worktreeSaved!.includes(ref));
    const said = JSON.stringify(await app.transcripts.history(session, Number.MAX_SAFE_INTEGER));

    assert.ok(said.includes(`Not all of the work from before is on it: look at`));
    await finished(app, session);
    wait(2.1);
    await until(
        () => app.sessionMeta(session)?.worktreeReleased?.branchWork === "kept",
        "again",
        30_000,
    );
    assert.ok(app.sessionMeta(session)!.worktreeReleased!.saved!.includes(ref));
    assert.equal(gitIn(repo, "rev-parse", ref), apart);
});

test("the output of a job, or a subagent, that wakes the worker takes the time away", async (t) => {
    const { app, worker, wait } = await setup(t);
    const { session } = await worker("job");
    const { path } = app.sessionMeta(session)!.worktree!;

    await finished(app, session);
    const { token } = handoffOf(app, session)!;

    await app.background.start(session, {
        command: "echo from the job",
        requestedBy: owner(app).id,
    });
    await until(() => handoffOf(app, session)?.token !== token, "the old time is gone", 60_000);
    await idle(app, session);
    await until(() => ![undefined, token].includes(handoffOf(app, session)?.token), "a new time");

    // Work that came in on another way.
    const second = handoffOf(app, session)!.token;

    await app.harness.commit(
        (tx) => tx.appendEntry(session, { kind: "pocket.test", data: {} }),
        BACKGROUND_CONTEXT,
    );
    wait(2.1);
    await until(() => handoffOf(app, session)?.token !== second, "looked at again");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(existsSync(path));
});

test("a clone that stays for its unsaved work loses what git ignores, and the owner can delete it", async (t) => {
    const { app, base, repo, worker, wait } = await setup(t);
    const { session } = await worker("changed", false);
    const me = owner(app).id;

    await envOf(app, session, repo);
    const scratch = app.workerSpace.folder(session);
    const clone = join(scratch, "copy");
    const target = join(clone, "ignored", "target");
    const outside = join(base, "outside");

    mkdirSync(outside);
    writeFileSync(join(outside, "mine"), "x");
    gitIn(scratch, "clone", "-q", repo, "copy");
    writeFileSync(join(clone, "app.ts"), "changed\n");
    writeFileSync(join(clone, ".git", "info", "exclude"), "link\ntracked/\n");
    symlinkSync(outside, join(clone, "link"), "junction");
    // A tracked file in an ignored folder, and a repository with work in another.
    mkdirSync(join(clone, "tracked"));
    writeFileSync(join(clone, "tracked", "by-git"), "x");
    gitIn(clone, "add", "-f", "tracked/by-git");
    writeFileSync(join(clone, "tracked", "built"), "x");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "big"), Buffer.alloc(20_000_000, 1));
    gitIn(join(clone, "ignored"), "clone", "-q", repo, "nested");
    writeFileSync(join(clone, "ignored", "nested", "new.ts"), "only here\n");

    await assert.rejects(app.workerSpace.deleteKept(me, Number(session)), /may use its folder/);
    wait(3);
    await app.workerSpace.sweep();
    assert.equal(readFileSync(join(clone, "app.ts"), "utf8"), "changed\n");
    assert.ok(existsSync(join(clone, "tracked", "by-git")));
    assert.ok(existsSync(join(clone, "ignored", "nested", "new.ts")));
    assert.equal(existsSync(join(clone, "tracked", "built")), false);
    assert.equal(existsSync(target), false);
    assert.equal(existsSync(join(clone, "link")), false);
    assert.ok(existsSync(join(outside, "mine")));

    const line = (await scanWorktreeInventory(app)).folders.find(({ path }) => path === scratch);

    assert.equal(line?.unsaved, Number(session));
    assert.ok(line!.bytes! < 5_000_000);
    assert.throws(() => app.workerSpace.deleteKept("nobody", Number(session)), /Only the owner/);
    await app.workerSpace.deleteKept(me, Number(session));
    assert.equal(existsSync(scratch), false);
});
