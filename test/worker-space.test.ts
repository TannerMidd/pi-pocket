import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, LiveDoc } from "@earendil-works/pi-durable";
import type { PocketApp } from "../src/server/app.ts";
import { Browsers } from "../src/server/browser.ts";
import { RunFailureDoc, SessionsDoc } from "../src/server/docs.ts";
import { scanWorktreeInventory } from "../src/server/worktree-inventory.ts";
import { lowDiskLimit } from "../src/server/worker-space.ts";
import { settleReleasedBranch } from "../src/server/worktrees.ts";
import type { WorktreeStorageFsOps } from "../src/server/worktree-storage.ts";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { echo, lastText, owner, say, scriptedModel, until } from "./helpers.ts";
import {
    gitIn,
    initWorktreeRepo,
    makeTempDir,
    openWorktreeApp,
    startPrivateHttp,
} from "./worktree-helpers.ts";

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
        provider: scriptedModel((context, ...rest) =>
            /do fails/.test(lastText(context as never).text)
                ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "it broke" })
                : typeof echo === "function"
                  ? echo(context, ...rest)
                  : echo,
        ).provider,
        now: () => Date.now() + clock.ahead,
        finishedGo: true,
        ...(worktreeFsOps === undefined ? {} : { worktreeFsOps }),
    });
    const outcome: { label: Awaited<ReturnType<PocketApp["classifyRunOutcome"]>> } = {
        label: "Completed",
    };

    app.classifyRunOutcome = () => Promise.resolve(outcome.label);
    // The app looks at a worker once its lead has the report, a moment after the run.
    const reported = new Set<ConversationId>();
    const cleanup = app.sessionCleanup.autoWorktreeCleanup;
    const releaseFinished = cleanup.releaseFinished.bind(cleanup);

    cleanup.releaseFinished = async (id) => {
        await releaseFinished(id);
        reported.add(id);
    };

    const lead = await app.commands.createSession(owner(app), { cwd: repo, title: "Lead" }, MODEL);

    await say(app, lead.id, "ready");

    const worker = async (title: string, worktree = true) => {
        const started = await app.linkedSessions.start(
            lead.id,
            { title, message: `do ${title}`, worktree },
            title,
        );

        await until(() => reported.has(started.session), "its lead has the report");
        await idle(app, started.session);

        return started;
    };

    /** Let hours go by, for the timers too. */
    const wait = (hours: number) => {
        clock.ahead += hours * HOUR;
        app.sessionCleanup.autoWorktreeCleanup.rescheduleCompletionReleases();
    };

    return { base, repo, app, lead, worker, wait, outcome };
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
    const { app, repo, worker, wait } = await setup(t);
    const { session } = await worker("merged");
    const { path, branch } = app.sessionMeta(session)!.worktree!;

    await finished(app, session);
    wait(2.1);
    await until(
        () => app.sessionMeta(session)?.worktreeReleased?.branchWork === "gone",
        "gone",
        60_000,
    );
    assert.match(app.sessionMeta(session)!.worktreeReleased!.tip!, /^[0-9a-f]{40}$/);
    // The commit is on record before the branch goes.
    const released = app.sessionMeta(session)!.worktreeReleased!;

    gitIn(repo, "branch", branch, released.tip!);
    await assert.rejects(
        settleReleasedBranch(released, [], undefined, false, async (tip) => {
            assert.equal(tip, released.tip);

            throw new Error("a crash");
        }),
        /a crash/,
    );
    assert.equal(gitIn(repo, "rev-parse", branch), released.tip);
    gitIn(repo, "branch", "-D", branch);
    // A crash before the result was on record, then a repository that cannot be reached for a time.
    await app.harness.commit(async (tx) => {
        delete (await tx.doc(SessionsDoc)).items[String(session)]!.worktreeReleased!.branchWork;
    }, BACKGROUND_CONTEXT);
    renameSync(repo, `${repo}-away`);
    await assert.rejects(app.sessionCleanup.autoWorktreeCleanup.settleBranch(session));
    renameSync(`${repo}-away`, repo);
    assert.equal(app.sessionMeta(session)!.worktreeReleased!.tip, released.tip);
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
    const { session: later } = await worker("old later");

    await finished(app, later);
    const after = await cleanup.sawOldReleases(me, first!.workers);

    assert.equal(handoffOf(app, later)!.unseen, true, "no notice named it");
    assert.deepEqual([after?.goes, after?.unseen], [3, true]);
    await cleanup.answerOldReleases(me, "keep", { [String(later)]: handoffOf(app, later)!.token });
    const rest = await cleanup.oldReleasesNotice(me);

    assert.deepEqual([rest?.goes, rest?.unseen], [2, false]);
    assert.ok(Math.abs(rest!.at - app.now() - 2 * HOUR) < 60_000, "2 hours from now");
    const { at } = handoffOf(app, seen.session)!;

    await cleanup.sawOldReleases(me, first!.workers);
    assert.equal(handoffOf(app, seen.session)!.at, at, "only once");
    wait(2.1);
    await until(() => paths.every((path) => !existsSync(path)), "both gone", 60_000);

    const [kept, other] = [await worker("old three"), await worker("old four")];

    await finished(app, kept.session);
    await finished(app, other.session);
    const named = async () => (await cleanup.oldReleasesNotice(me))!.workers;

    await cleanup.answerOldReleases(me, "keep", await named());
    assert.equal(await cleanup.oldReleasesNotice(me), undefined);
    assert.equal(handoffOf(app, kept.session), undefined);
    assert.match(app.sessionMeta(kept.session)!.worktreeKept!, /You chose to keep it/);
    await cleanup.releaseFinished(kept.session);
    assert.equal(handoffOf(app, kept.session), undefined, "it stays kept");

    const last = await worker("old five");
    const path = app.sessionMeta(last.session)!.worktree!.path;

    await finished(app, last.session);
    await cleanup.answerOldReleases(me, "now", await named());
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
    const { app, lead, worker, wait } = await setup(t);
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

    // One that its lead archived still goes, a complete time after the output.
    const archived = await worker("archived");
    const tree = app.sessionMeta(archived.session)!.worktree!.path;

    await finished(app, archived.session);
    await app.linkedSessions.archive(lead.id, { to: archived.address }, "archive-1");
    const { at } = handoffOf(app, archived.session)!;

    await app.background.start(archived.session, {
        command: "echo from the job",
        requestedBy: owner(app).id,
    });
    await until(() => handoffOf(app, archived.session)!.at > at, "its time starts again", 60_000);
    await idle(app, archived.session);
    assert.equal(handoffOf(app, archived.session)!.trigger, "archive");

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
    await until(() => !existsSync(tree), "the archived one went", 60_000);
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

test("a scratch folder that Pi Pocket did not make stays, and shows in the list", async (t) => {
    const { app, repo, worker, wait } = await setup(t);
    const { session } = await worker("mine", false);
    const own = app.workerSpace.folder(session);
    const others = ["77777", "a-folder", ".gone-5-abcdef01"].map((name) =>
        join(app.workerSpace.root, name),
    );

    await envOf(app, session, repo);

    for (const path of others) {
        mkdirSync(path);
        writeFileSync(join(path, "file"), "x");
    }

    wait(3);
    await app.workerSpace.sweep(true);
    assert.equal(existsSync(own), false);
    assert.ok(others.every((path) => existsSync(join(path, "file"))));
    const { folders } = await scanWorktreeInventory(app);

    for (const path of others) {
        const release = folders.find((folder) => folder.path === path)?.release;

        assert.match(JSON.stringify(release), /"stays":.*did not make/);
    }

    // Another folder at the place of its own.
    await envOf(app, session, repo);
    renameSync(own, `${own}-away`);
    mkdirSync(own);
    await app.workerSpace.sweep(true);
    assert.ok(existsSync(own));
});

test("a repository made in the scratch folder itself keeps its commits, without the temporary files", async (t) => {
    const { app, repo, worker, wait } = await setup(t);
    const { session } = await worker("root", false);
    const scratch = app.workerSpace.folder(session);

    await envOf(app, session, repo);
    gitIn(scratch, "init", "-q");
    gitIn(scratch, "remote", "add", "origin", repo);
    writeFileSync(join(scratch, "new.ts"), "only here\n");
    gitIn(scratch, "add", "new.ts");
    gitIn(scratch, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "only here");
    writeFileSync(join(scratch, "t", "temporary"), "x");
    wait(3);
    await app.workerSpace.sweep(true);
    assert.equal(gitIn(scratch, "log", "-1", "--format=%s"), "only here");
    assert.equal(existsSync(join(scratch, "t")), false);

    gitIn(scratch, "push", "-q", "origin", "HEAD:refs/heads/taken");
    gitIn(scratch, "fetch", "-q");
    await app.workerSpace.sweep(true);
    assert.equal(existsSync(scratch), false);
});

test("without Run outcomes, a report counts as the end, but not one that asks something", async (t) => {
    const { app, worker, wait, outcome } = await setup(t);

    app.config.setExtensionEnabled("run-outcomes.ts", false);
    outcome.label = undefined;
    const { session: done } = await worker("done `a ? b : c`, see https://x.test/?q=1");
    const { session: asks } = await worker("asks: which branch?");

    await finished(app, done);
    wait(23);
    await app.sessionCleanup.autoWorktreeCleanup.releaseFinished(asks);
    assert.equal(handoffOf(app, asks), undefined);
    wait(1.1);
    await app.sessionCleanup.autoWorktreeCleanup.releaseFinished(asks);
    assert.equal(handoffOf(app, asks)?.trigger, "report");
});

test("an answer that is not clearly the end counts after a day with no new work", async (t) => {
    const { app, worker, wait, outcome } = await setup(t);
    const cleanup = app.sessionCleanup.autoWorktreeCleanup;

    app.config.setExtensionEnabled("run-outcomes.ts", true);

    outcome.label = "Needs input";
    const { session: asks } = await worker("asks");

    outcome.label = undefined;
    const { session: unclear } = await worker("unclear");

    const look = async () => {
        outcome.label = "Needs input";
        await cleanup.releaseFinished(asks);
        outcome.label = undefined;
        await cleanup.releaseFinished(unclear);

        return [asks, unclear].map((id) => handoffOf(app, id)?.trigger);
    };

    wait(23);
    assert.deepEqual(await look(), [undefined, undefined]);
    wait(1.1);
    assert.deepEqual(await look(), ["report", "report"]);
    assert.ok(Math.abs(handoffOf(app, asks)!.at - app.now()) < 60_000, "then the normal time");
});

test("a command waits while the rest of a scratch folder is deleted, then it runs", async (t) => {
    const { app, repo, worker } = await setup(t);
    const { session } = await worker("locked", false);

    await envOf(app, session, repo);
    const scratch = app.workerSpace.folder(session);

    gitIn(scratch, "clone", "-q", repo, "copy");
    writeFileSync(join(scratch, "copy", "app.ts"), "changed\n");
    writeFileSync(join(scratch, "rest"), "x");
    let checks = 0;
    let restAtStart: boolean | undefined;
    let command: Promise<void> | undefined;

    await app.workerSpace.remove(Number(session), async () => {
        checks++;

        if (checks === 2) {
            command = envOf(app, session, repo).then(() => {
                restAtStart = existsSync(join(scratch, "rest"));
            });
            await new Promise((resolve) => setTimeout(resolve, 200));
            assert.equal(restAtStart, undefined, "it waits");
        }
    });
    await command;
    assert.equal(restAtStart, false);
    assert.ok(existsSync(join(scratch, "copy", "app.ts")));
    assert.equal(app.workerSpace.staysBecause(Number(session)), undefined, "in use again");
});

test("the notice counts as seen only once it is on the screen", async (t) => {
    const { app, base, worker } = await setup(t, { before: true });
    const { session } = await worker("old");

    await finished(app, session);
    const browsers = new Browsers({
        dataDir: mkdtempSync(join(base, "browser-")),
        load: async () => undefined,
        save: () => {},
    });

    t.after(() => browsers.closeAll());
    const { base: url } = await startPrivateHttp(t, app);
    const page = await browsers.open(1);
    const shows = (script: string) =>
        until(async () => (await page.evaluate(script)) === "true", script, 30_000);

    await page.navigate(`${url}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await shows(`return String(document.querySelector(".layout") !== null);`);
    await page.evaluate(`
        const cover = document.createElement("div");

        cover.id = "cover";
        cover.style = "position: fixed; inset: 0; z-index: 99999; background: black";
        document.body.append(cover);
    `);
    await shows(`return String(document.querySelector(".old-worktrees-bar") !== null);`);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    assert.equal(handoffOf(app, session)!.unseen, true, "under something else");
    await page.evaluate(`document.querySelector("#cover").remove();`);
    await until(() => handoffOf(app, session)!.unseen !== true, "seen");
    await page.evaluate(`
        [...document.querySelectorAll(".old-worktrees-bar .button")]
            .find((button) => button.textContent.trim() === "Keep").click();
    `);
    await until(() => handoffOf(app, session) === undefined, "kept");
    assert.match(app.sessionMeta(session)!.worktreeKept!, /You chose/);
    await browsers.closeAll();
});

test("worktrees that somebody removed by hand close with no note, and many that stay give one note", async (t) => {
    const { app, base, repo, lead, worker, wait } = await setup(t);
    const notes = async () =>
        JSON.stringify(await app.transcripts.history(lead.id, Number.MAX_SAFE_INTEGER));

    const start = async (title: string) => {
        const { session } = await worker(title);

        await finished(app, session);

        return { session, ...app.sessionMeta(session)!.worktree! };
    };

    const byHand = await start("by hand");
    const pruned = await start("still listed");
    const other = await start("listed too");
    const root = dirname(byHand.path);

    // A drive that is not connected.
    renameSync(root, join(base, "away"));
    wait(2.1);
    await until(
        () =>
            [byHand, pruned, other].every(({ session }) =>
                /not connected/.test(handoffOf(app, session)?.kept ?? ""),
            ),
        "they wait",
        30_000,
    );
    renameSync(join(base, "away"), root);

    gitIn(repo, "worktree", "remove", "--force", byHand.path);
    rmSync(pruned.path, { recursive: true });
    rmSync(other.path, { recursive: true });
    wait(0);

    for (const { session } of [byHand, pruned, other]) {
        app.sessionCleanup.autoWorktreeCleanup.scheduleCompletionRelease(
            session,
            handoffOf(app, session)!.token,
            { reschedule: true },
        );
    }

    await until(() => app.sessionMeta(byHand.session)?.worktree === undefined, "closed", 30_000);
    assert.equal(app.sessionMeta(byHand.session)!.worktreeReleased!.branchWork, "kept");
    assert.ok(gitIn(repo, "rev-parse", byHand.branch) !== "");
    await until(async () => (await notes()).includes("kept 2 worker folders"), "1 note", 30_000);
    const said = await notes();

    assert.equal(said.split("Git still lists it").length, 2, "the reason once");
    const texts = said.match(/"(kept|removed|says:) [^"]*/g) ?? [];

    assert.deepEqual([texts.length, texts[0]!.includes(byHand.branch)], [1, false]);
    assert.ok(app.sessionMeta(pruned.session)?.worktree !== undefined);

    // New work makes it again, as for any other.
    await say(app, byHand.session, "again");
    assert.ok(existsSync(byHand.path));
});

test("a worker that failed goes too, after a day with no new work", async (t) => {
    const { app, repo, worker, wait } = await setup(t);
    const { session } = await worker("fails");
    const cleanup = app.sessionCleanup.autoWorktreeCleanup;

    const look = async () => {
        await cleanup.releaseFinished(session);

        return handoffOf(app, session)?.trigger;
    };

    // Without a worktree, only its scratch folder waits: the day, then the normal time.
    const { session: other } = await worker("fails too", false);
    const scratch = app.workerSpace.folder(other);

    for (const id of [session, other]) {
        await until(
            async () =>
                (await app.harness.snapshot(LiveDoc, id, BACKGROUND_CONTEXT))?.runFailure !==
                undefined,
            "it failed",
        );
        await idle(app, id);
        // The app notes this a moment later.
        await until(
            () => app.sessionMeta(id)!.updatedAt > app.sessionMeta(id)!.createdAt,
            "its last activity",
        );
    }

    await envOf(app, other, repo);
    wait(23);
    assert.equal(await look(), undefined);
    // A new name is no new work.
    await app.commands.updateSession(session, owner(app), { title: "Renamed" });
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(session)]!.updatedAt = app.now();
    }, BACKGROUND_CONTEXT);
    wait(1.1);
    assert.equal(await look(), "report");
    await app.workerSpace.sweep();
    assert.ok(existsSync(scratch), "its normal time starts now");
    wait(2);
    await app.workerSpace.sweep();
    assert.equal(existsSync(scratch), false);
});

test("a new name for a worker that failed before the update does not skip the notice", async (t) => {
    const { app, worker, wait } = await setup(t, { before: true });
    const { session } = await worker("fails");

    // An earlier version did not write when it failed.
    await until(
        async () =>
            (await app.harness.snapshot(RunFailureDoc, session, BACKGROUND_CONTEXT))?.at !==
            undefined,
        "it failed",
    );
    await app.harness.commit(async (tx) => {
        delete (await tx.doc(RunFailureDoc, session)).at;
        (await tx.doc(SessionsDoc)).items[String(session)]!.updatedAt = Date.now() + 2e9;
    }, BACKGROUND_CONTEXT);
    wait(25);
    await app.sessionCleanup.autoWorktreeCleanup.releaseFinished(session);
    assert.equal(handoffOf(app, session)?.unseen, true);
});

test("a folder made again by a try that then failed is taken over by the next one", async (t) => {
    const { app, lead, worker, wait } = await setup(t);
    const { session, address } = await worker("half back");
    const { path, branch } = app.sessionMeta(session)!.worktree!;

    await finished(app, session);
    writeFileSync(join(path, "left.ts"), "left\n");
    wait(2.1);
    await until(
        () => app.sessionMeta(session)?.worktreeReleased?.branchWork !== undefined,
        "gone",
        30_000,
    );
    const { managedStorage } = app;
    const record = managedStorage.recordWorktree.bind(managedStorage);
    const send = (key: string) =>
        app.linkedSessions.send(lead.id, { to: address, message: "more" }, key);

    managedStorage.recordWorktree = () => {
        throw new Error("the check failed");
    };

    await assert.rejects(send("more-1"), /the check failed/);
    managedStorage.recordWorktree = record;
    assert.ok(existsSync(path));
    assert.ok(app.sessionMeta(session)?.worktreeReleased !== undefined);

    // Not one that is not complete, or on another branch.
    rmSync(join(path, "app.ts"));
    await assert.rejects(send("more-2"), /could not be made again/);
    gitIn(path, "checkout", "-q", "--", "app.ts");
    gitIn(path, "checkout", "-q", "-b", "other");
    await assert.rejects(send("more-3"), /could not be made again/);
    gitIn(path, "checkout", "-q", branch);

    await send("more-4");
    await idle(app, session);
    assert.equal(app.sessionMeta(session)?.worktreeReleased, undefined);
    assert.equal(app.sessionMeta(session)?.worktree?.path, path);
    assert.equal(readFileSync(join(path, "left.ts"), "utf8"), "left\n");
});

test(
    "nothing goes while nobody can tell where another session works",
    { skip: process.platform === "win32" || process.getuid?.() === 0 },
    async (t) => {
        const { app, base, worker, wait } = await setup(t);
        const { session } = await worker("waits");
        const { path } = app.sessionMeta(session)!.worktree!;
        const closed = join(base, "closed");

        await finished(app, session);
        mkdirSync(join(closed, "project"), { recursive: true });
        await app.commands.createSession(owner(app), {
            cwd: join(closed, "project"),
            title: "Elsewhere",
        });
        chmodSync(closed, 0o000);

        try {
            // Longer than a look counts.
            await new Promise((resolve) => setTimeout(resolve, 2100));
            wait(2.1);
            await until(
                () => /cannot tell where .*closed/.test(handoffOf(app, session)?.kept ?? ""),
                "it stays",
                30_000,
            );
            const [line] = (await scanWorktreeInventory(app)).folders;

            assert.equal(line?.eligibleForRemoval, false);
        } finally {
            chmodSync(closed, 0o700);
        }

        await new Promise((resolve) => setTimeout(resolve, 2100));
        app.sessionCleanup.autoWorktreeCleanup.scheduleCompletionRelease(
            session,
            handoffOf(app, session)!.token,
            { reschedule: true },
        );
        await until(() => !existsSync(path), "gone", 30_000);
    },
);

test(
    "a list of programs that is not complete counts as in use",
    { skip: process.platform === "win32" || process.platform === "linux" },
    (t) => {
        const base = makeTempDir(t, "pp-ws-lsof-");
        const bin = join(base, "lsof");

        const user = (script: string) => {
            writeFileSync(bin, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
            const { stdout } = spawnSync(
                process.execPath,
                [join(import.meta.dirname, "../src/server/worker-space-helper.js")],
                {
                    input: JSON.stringify({ do: "user", path: base }),
                    env: { ...process.env, PATH: `${base}:/bin:/usr/bin` },
                    encoding: "utf8",
                },
            );

            return (JSON.parse(stdout) as { user?: string }).user;
        };

        const all = "printf 'p%s\\ncnode\\nfcwd\\nn/\\n' $PPID";

        assert.equal(user(all), undefined);
        assert.match(user(`${all}; exit 1`)!, /could not be read/);
        assert.match(user(`${all}; kill -9 $$`)!, /could not be read/);
        assert.match(user("printf 'p1\\ncinit\\nfcwd\\nn/\\n'")!, /could not be read/);
        assert.match(user("exit 0")!, /could not be read/);
    },
);

test("a list with no time to look shows each worker, and its size once it is measured", async (t) => {
    const { app, worker } = await setup(t);
    const sessions = [(await worker("one")).session, (await worker("two")).session];

    for (const session of sessions) {
        await finished(app, session);
    }

    const rows = async () =>
        (await scanWorktreeInventory(app, { maxScanMs: -1 })).folders.filter(
            ({ kind }) => kind === "session",
        );
    const first = await rows();

    assert.equal(first.length, 2);
    assert.ok(first.every(({ bytes }) => bytes === undefined));
    assert.ok(first.every(({ release }) => release !== undefined && "goesAt" in release));
    await until(async () => (await rows()).every(({ bytes }) => (bytes ?? 0) > 0), "sizes", 30_000);
});

test("a clean clone that a worktree elsewhere needs stays", async (t) => {
    const { app, base, repo, worker, wait } = await setup(t);
    const { session } = await worker("main of another", false);
    const clone = join(app.workerSpace.folder(session), "copy");
    const elsewhere = join(base, "elsewhere");

    await envOf(app, session, repo);
    gitIn(app.workerSpace.root, "clone", "-q", repo, clone);
    gitIn(clone, "worktree", "add", "-q", "--detach", elsewhere);
    gitIn(
        elsewhere,
        "-c",
        "user.name=a",
        "-c",
        "user.email=a@b",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "only here",
    );
    mkdirSync(join(clone, "ignored"));
    writeFileSync(join(clone, "ignored", "big"), "x");
    wait(3);
    await app.workerSpace.sweep(true);
    assert.equal(gitIn(elsewhere, "log", "-1", "--format=%s"), "only here");
    assert.equal(existsSync(join(clone, "ignored")), false);

    assert.match(app.workerSpace.staysBecause(Number(session))!, /Another folder uses this one: /);
    await assert.rejects(
        app.workerSpace.deleteKept(owner(app).id, Number(session)),
        (error: Error) =>
            error.message === `Another folder uses this one: ${realpathSync.native(elsewhere)}`,
    );
    assert.equal(gitIn(elsewhere, "log", "-1", "--format=%s"), "only here");

    gitIn(clone, "worktree", "remove", elsewhere);
    await app.workerSpace.sweep(true);
    assert.equal(existsSync(clone), false);
});

test("an old size is not shown as complete when a new measure was cut off", async (t) => {
    const { app, worker, wait } = await setup(t);
    const { session } = await worker("grows");
    const { path } = app.sessionMeta(session)!.worktree!;
    const scan = async (maxScanMs?: number) =>
        (
            await scanWorktreeInventory(app, maxScanMs === undefined ? {} : { maxScanMs })
        ).folders.find((folder) => folder.path === path)!;

    const small = (await scan()).bytes!;

    assert.ok(small > 0);
    assert.equal((await scan(-1)).bytes, small, "measured a moment ago");
    writeFileSync(join(path, "big"), Buffer.alloc(3_000_000, 1));
    wait(1);
    assert.equal((await scan(-1)).bytes, undefined);
    await until(async () => ((await scan(-1)).bytes ?? 0) > 3_000_000, "the longer one", 30_000);
    assert.equal((await scan(-1)).bytesTruncated, undefined);
});
