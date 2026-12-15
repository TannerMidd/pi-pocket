import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../src/server/app.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { scanWorktreeInventory, type WorktreeInventory } from "../src/server/worktree-inventory.ts";
import { WORKTREE_ROOT_MARKER } from "../src/server/worktree-storage.ts";
import { context, fakeTab, owner, say, scriptedModel, until } from "./helpers.ts";
import {
    apiPost,
    commitSessionMeta,
    createGate,
    expectHttpStatus,
    gitIn,
    initWorktreeRepo,
    makeTempDir,
    openWorktreeApp,
    sleep,
    startPrivateHttp,
} from "./worktree-helpers.ts";

const REPO_FILES = { ".gitignore": "dist/\n.env\n*.ignored\n", "app.ts": "export const v = 1;\n" };
const MODEL_OPT = { model: { provider: "faux", modelId: "faux-1" } };

const openTestApp = (
    t: TestContext,
    dataDir: string,
    defaultCwd: string,
    worktreeCompletionGraceMs = 25,
    worktreesDir?: string,
) =>
    openWorktreeApp(t, {
        dataDir,
        defaultCwd,
        provider: scriptedModel().provider,
        worktreeCompletionGraceMs,
        worktreesDir,
    });

async function setupSuite(
    t: TestContext,
    prefix: string,
    options: { graceMs?: number; worktreesDir?: string; leadWorktree?: boolean } = {},
) {
    const base = makeTempDir(t, prefix);
    const dataDir = join(base, "data");
    const repo = initWorktreeRepo(join(base, "repo"), REPO_FILES);
    const app = await openTestApp(t, dataDir, repo, options.graceMs ?? 25, options.worktreesDir);
    const lead = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Lead", ...(options.leadWorktree ? { worktree: true } : {}) },
        MODEL_OPT,
    );

    await say(app, lead.id, "ready");

    return { base, dataDir, repo, app, lead };
}

const waitWorkerIdle = (app: PocketApp, session: ConversationId, label: string) =>
    until(() => !app.isBusy(session) && !app.linkedSessions.hasPendingReport(session), label);

const waitReleased = (app: PocketApp, session: ConversationId, label: string) =>
    until(() => app.sessionMeta(session)?.worktreeReleased?.state === "released", label);

const setArchived = (app: PocketApp, session: ConversationId, archived: boolean) =>
    app.commands.updateSession(session, owner(app), { archived });

async function startFinishedWorker(
    app: PocketApp,
    leadId: ConversationId,
    title: string,
    key: string,
    worktree = true,
) {
    const started = await app.linkedSessions.start(
        leadId,
        { title, message: `complete ${title}`, worktree },
        key,
    );

    await waitWorkerIdle(app, started.session, `${title} finished and reported`);

    return started;
}

const archiveWorker = (
    app: PocketApp,
    leadId: ConversationId,
    worker: { address: string },
    key: string,
) => app.linkedSessions.archive(leadId, { to: worker.address, archived: true }, key);

test("team archive releases stamped linked-worker worktree with active parent, keeps branch/transcript, blocks resumed execution before/after reopen, and recovers safely from crash", async (t) => {
    const base = makeTempDir(t, "pp-4a-main-");
    const dataDir = join(base, "data");
    const repo = initWorktreeRepo(join(base, "repo"), REPO_FILES);
    const app = await openTestApp(t, dataDir, repo, 25);

    // Disable optional session-cleanup extension and keep opt-in idle sweep off: completion cleanup must stay independent.
    await app.setExtensionEnabled(owner(app), "session-cleanup.ts", false);
    assert.equal(app.config.worktreeAutoCleanup.enabled, false);
    assert.equal(app.config.worktreeCleanupOnComplete, true);

    const guest = app.config.addUser("Guest", "guest");
    const ownerTab = fakeTab(undefined, owner(app));

    await app.attach(ownerTab.client);
    assert.equal(
        (ownerTab.last("hello") as { server?: { worktreeCleanupOnComplete?: boolean } })?.server
            ?.worktreeCleanupOnComplete,
        true,
    );

    const { base: url } = await startPrivateHttp(t, app);

    assert.equal(
        (await apiPost(url, "/api/settings", guest.token, { worktreeCleanupOnComplete: false }))
            .status,
        403,
    );
    assert.equal(
        (
            await apiPost(url, "/api/settings", app.config.ownerToken, {
                worktreeCleanupOnComplete: "no",
            })
        ).status,
        400,
    );

    const lead = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Lead", worktree: true },
        MODEL_OPT,
    );

    await say(app, lead.id, "start lead");
    const leadTree = app.sessionMeta(lead.id)!.worktree!;

    assert.equal(app.sessionMeta(lead.id)?.worktreeAutoRelease, undefined);

    const worker = await startFinishedWorker(app, lead.id, "Worker A", "worker-a-1");
    const workerMeta = app.sessionMeta(worker.session)!;
    const workerTree = workerMeta.worktree!;

    assert.equal(workerMeta.worktreeAutoRelease, true);
    assert.equal(app.sessionMeta(lead.id)?.worktreeAutoReleaseDisqualified, true);
    assert.equal(app.sessionMeta(lead.id)?.worktreeAutoRelease, undefined);

    writeFileSync(join(workerTree.path, "feature.ts"), "export const ok = true;\n");
    gitIn(workerTree.path, "add", "feature.ts");
    gitIn(workerTree.path, "commit", "-qm", "worker commit");
    const commitSha = gitIn(workerTree.path, "rev-parse", "HEAD");

    await sleep(60);
    assert.equal(existsSync(workerTree.path), true);

    await archiveWorker(app, lead.id, worker, "archive-worker-a");
    await waitReleased(app, worker.session, "worker worktree released after grace");

    assert.equal(existsSync(workerTree.path), false);
    assert.equal(existsSync(leadTree.path), true);
    assert.equal(app.sessionMeta(worker.session)?.worktree, undefined);
    assert.equal(app.sessionMeta(worker.session)?.worktreeReleased?.branch, workerTree.branch);
    assert.notEqual(app.cwdOf(worker.session), repo);
    assert.notEqual(app.cwdOf(worker.session), leadTree.path);
    assert.equal(gitIn(repo, "rev-parse", `refs/heads/${workerTree.branch}`), commitSha);
    assert.ok(
        (await app.transcripts.history(worker.session, Number.MAX_SAFE_INTEGER)).length > 0,
        "transcript remains inspectable",
    );
    const otherRepo = initWorktreeRepo(join(base, "other"), REPO_FILES);
    const other = await app.commands.createSession(owner(app), { cwd: otherRepo }, MODEL_OPT);
    const br = (i: WorktreeInventory, r = repo, n = workerTree.branch) =>
        i.branches.find((x) => x.repoPath === r && x.branch === n);

    gitIn(otherRepo, "branch", workerTree.branch);
    gitIn(repo, "branch", "pocket/x");
    const inv = await scanWorktreeInventory(app);
    const [b, o, u, s] = [br(inv), br(inv, otherRepo), br(inv, repo, "pocket/x"), inv.summary];

    assert.deepEqual([s.leftoverBranchCount, s.liveBranchCount, b?.state], [1, 1, "retained"]);
    assert.deepEqual([b?.ownership.status, o?.state, u?.state], ["session", "unknown", "unknown"]);
    gitIn(repo, "worktree", "add", join(base, "ext"), workerTree.branch);
    assert.equal(br(await scanWorktreeInventory(app))?.state, "unknown");
    gitIn(repo, "worktree", "remove", join(base, "ext"));
    await commitSessionMeta(app, context, other.id, (m) => {
        m.worktreeReleased = { branch: workerTree.branch, source: repo, at: 1, state: "released" };
    });
    assert.equal(br(await scanWorktreeInventory(app))?.state, "unknown");

    const expectReleased409 = expectHttpStatus(409, workerTree.branch);

    for (const op of [
        () =>
            app.commands.submit(worker.session, owner(app), {
                text: "continue",
                requestId: "released-submit-1",
            }),
        () =>
            app.linkedSessions.send(
                lead.id,
                { to: worker.address, message: "follow up" },
                "released-send-1",
            ),
        () => app.shell.start(worker.session, owner(app), { command: "pwd" }),
        () => app.commands.configure(worker.session, owner(app), { cwd: repo }),
    ]) {
        await assert.rejects(op(), expectReleased409);
    }

    assert.throws(() => app.envFor(worker.session), expectReleased409);

    const crashWorker = await startFinishedWorker(app, lead.id, "Crash Worker", "crash-w-1");
    const crashTree = app.sessionMeta(crashWorker.session)!.worktree!;

    gitIn(repo, "worktree", "remove", crashTree.path);
    await commitSessionMeta(app, context, crashWorker.session, (meta) => {
        meta.archived = true;
        meta.worktreeReleased = {
            branch: crashTree.branch,
            source: crashTree.source,
            at: app.now(),
            state: "releasing",
        };
    });

    const recoverWorker = await startFinishedWorker(app, lead.id, "Recover Worker", "recover-w-1");
    const recoverTree = app.sessionMeta(recoverWorker.session)!.worktree!;

    await setArchived(app, recoverWorker.session, true);
    await app.close();

    const reopened = await openTestApp(t, dataDir, repo, 25);

    await assert.rejects(
        reopened.commands.submit(worker.session, owner(reopened), {
            text: "after reopen",
            requestId: "released-submit-2",
        }),
        expectReleased409,
    );
    assert.ok(
        (await reopened.transcripts.history(worker.session, Number.MAX_SAFE_INTEGER)).length > 0,
    );
    await setArchived(reopened, worker.session, false);
    await setArchived(reopened, worker.session, true);
    const removed = await reopened.sessionCleanup.remove(owner(reopened).id, [
        Number(worker.session),
    ]);

    assert.equal(removed[0]?.done, true);
    assert.equal(reopened.sessionMeta(worker.session), undefined);

    assert.equal(reopened.sessionMeta(crashWorker.session)?.worktree, undefined);
    assert.equal(reopened.sessionMeta(crashWorker.session)?.worktreeReleased?.state, "released");
    assert.notEqual(reopened.cwdOf(crashWorker.session), crashTree.source);

    await waitReleased(
        reopened,
        recoverWorker.session,
        "startup recovery released stamped archived worker",
    );
    assert.equal(existsSync(recoverTree.path), false);
    assert.equal(existsSync(leadTree.path), true);
});

test("protects parent, ordinary, legacy, shared-folder, non-owner, disabled-at-creation, lead-archived, and persistently disqualified workers", async (t) => {
    const { repo, app, lead } = await setupSuite(t, "pp-4a-prot-", {
        graceMs: 20,
        leadWorktree: true,
    });
    const guest = app.config.addUser("Guest", "guest");

    const createStandaloneWt = async (title: string) => {
        const s = await app.commands.createSession(
            owner(app),
            { cwd: repo, title, worktree: true },
            MODEL_OPT,
        );

        await say(app, s.id, title);

        return { id: s.id, path: app.sessionMeta(s.id)!.worktree!.path };
    };

    const ordinary = await createStandaloneWt("Ordinary");

    await setArchived(app, ordinary.id, true);

    const leadPath = app.sessionMeta(lead.id)!.worktree!.path;
    const openChild = await startFinishedWorker(app, lead.id, "Open Child", "open-child-1");
    const openChildPath = app.sessionMeta(openChild.session)!.worktree!.path;

    await setArchived(app, lead.id, true);

    const legacy = await createStandaloneWt("Legacy");

    await commitSessionMeta(app, context, legacy.id, (meta) => {
        meta.linkedFrom = { id: Number(lead.id) };
    });
    await setArchived(app, legacy.id, true);

    const sharedWorker = await startFinishedWorker(
        app,
        lead.id,
        "Shared Worker",
        "shared-w-1",
        false,
    );

    await setArchived(app, sharedWorker.session, true);

    const guestLead = await app.commands.createSession(
        guest.user,
        { cwd: repo, title: "Guest Lead" },
        MODEL_OPT,
    );

    await app.commands.submit(guestLead.id, guest.user, {
        text: "guest lead hello",
        requestId: "g-lead-1",
    });
    await until(() => !app.isBusy(guestLead.id), "guest lead finished");
    const guestWorker = await startFinishedWorker(app, guestLead.id, "Guest Worker", "guest-w-1");
    const guestWorkerPath = app.sessionMeta(guestWorker.session)!.worktree!.path;

    assert.equal(app.sessionMeta(guestWorker.session)?.worktreeAutoRelease, undefined);
    await setArchived(app, guestWorker.session, true);

    await app.setWorktreeCleanupOnComplete(owner(app), false);
    const createdWhileOff = await startFinishedWorker(app, lead.id, "Created Off", "created-off-1");
    const createdWhileOffPath = app.sessionMeta(createdWhileOff.session)!.worktree!.path;

    assert.equal(app.sessionMeta(createdWhileOff.session)?.worktreeAutoRelease, undefined);
    await app.setWorktreeCleanupOnComplete(owner(app), true);
    await setArchived(app, createdWhileOff.session, true);

    const disqualified = await startFinishedWorker(app, lead.id, "Disqualified", "disq-1");
    const disqPath = app.sessionMeta(disqualified.session)!.worktree!.path;

    await commitSessionMeta(app, context, disqualified.session, (meta) => {
        meta.worktreeAutoReleaseDisqualified = true;
    });
    await setArchived(app, disqualified.session, true);

    const inheritedSrc = await createStandaloneWt("InheritedSrc");
    const inheritedWorker = await startFinishedWorker(app, lead.id, "InheritedWorker", "inh-w-1");

    await app.commands.removeWorktree(inheritedWorker.session, owner(app), false);
    await app.commands.configure(inheritedWorker.session, owner(app), { cwd: inheritedSrc.path });
    await setArchived(app, inheritedSrc.id, true);
    await app.sessionCleanup.remove(owner(app).id, [Number(inheritedSrc.id)]);
    await setArchived(app, inheritedWorker.session, true);

    await sleep(120);

    for (const keptPath of [
        ordinary.path,
        leadPath,
        openChildPath,
        legacy.path,
        repo,
        guestWorkerPath,
        createdWhileOffPath,
        disqPath,
        inheritedSrc.path,
    ]) {
        assert.equal(existsSync(keptPath), true, `expected protected path to remain: ${keptPath}`);
    }

    assert.equal(app.sessionMeta(inheritedWorker.session)?.worktree?.path, inheritedSrc.path);
    assert.equal(app.sessionMeta(inheritedWorker.session)?.worktreeAutoRelease, undefined);
    assert.equal(app.sessionMeta(inheritedWorker.session)?.worktreeReleased, undefined);

    const movedSrc = await createStandaloneWt("MovedSrc");
    const movedWorker = await startFinishedWorker(app, lead.id, "MovedWorker", "moved-w-1");

    await app.commands.configure(movedWorker.session, owner(app), { cwd: movedSrc.path });
    await setArchived(app, movedWorker.session, true);
    await waitReleased(app, movedWorker.session, "moved worker released own worktree");
    await setArchived(app, movedSrc.id, true);
    const blocked = await app.sessionCleanup.remove(owner(app).id, [Number(movedSrc.id)]);

    assert.equal(blocked[0]?.done, false);
    assert.equal(app.sessionMeta(movedSrc.id)?.worktree?.path, movedSrc.path);
    assert.equal(app.sessionMeta(movedWorker.session)?.worktree, undefined);
    assert.equal(existsSync(movedSrc.path), true);
    assert.equal(
        (await app.sessionCleanup.remove(owner(app).id, [Number(movedWorker.session)]))[0]?.done,
        true,
    );
    assert.equal(
        (await app.sessionCleanup.remove(owner(app).id, [Number(movedSrc.id)]))[0]?.done,
        true,
    );
    assert.equal(existsSync(movedSrc.path), false);
});

test("skips dirty, ignored, shared, and final-barrier unarchived/disabled worktrees without removing them", async (t) => {
    const { base, repo, app, lead } = await setupSuite(t, "pp-4a-safe-", { graceMs: 20 });

    const dirty = await startFinishedWorker(app, lead.id, "Dirty", "dirty-1");
    const dirtyPath = app.sessionMeta(dirty.session)!.worktree!.path;

    writeFileSync(join(dirtyPath, "app.ts"), "export const v = 999;\n");
    await archiveWorker(app, lead.id, dirty, "arch-dirty");

    const ignored = await startFinishedWorker(app, lead.id, "Ignored", "ignored-1");
    const ignoredPath = app.sessionMeta(ignored.session)!.worktree!.path;

    mkdirSync(join(ignoredPath, "dist"), { recursive: true });
    writeFileSync(join(ignoredPath, "dist", "out.js"), "// built\n");
    await archiveWorker(app, lead.id, ignored, "arch-ignored");

    const shared = await startFinishedWorker(app, lead.id, "Shared", "shared-1");
    const sharedPath = app.sessionMeta(shared.session)!.worktree!.path;

    await app.commands.createSession(owner(app), { cwd: sharedPath, title: "Occupant" });
    await archiveWorker(app, lead.id, shared, "arch-shared");

    const flagged: { session: ConversationId; path: string; flag: string; tag: string }[] = [];

    for (const [flag, tag, key] of [
        ["--skip-worktree", "S", "skip-wt-1"],
        ["--assume-unchanged", "h", "assume-unch-1"],
    ] as const) {
        const w = await startFinishedWorker(app, lead.id, flag.slice(2), key);
        const wPath = app.sessionMeta(w.session)!.worktree!.path;

        gitIn(wPath, "update-index", flag, "app.ts");
        writeFileSync(join(wPath, "app.ts"), `export const v = "${flag}";\n`);
        await archiveWorker(app, lead.id, w, `arch-${key}`);
        flagged.push({ session: w.session, path: wPath, flag, tag });
    }

    await sleep(140);
    await until(
        () => flagged.every(({ session }) => !app.sessionMeta(session)?.worktreeReleaseHandoff),
        "index-flagged handoffs settled",
    );

    for (const kept of [dirtyPath, ignoredPath, sharedPath]) {
        assert.equal(existsSync(kept), true);
    }

    for (const { session, path: kept, flag, tag } of flagged) {
        assert.equal(existsSync(kept), true, `${flag} checkout must stay`);
        assert.equal(app.sessionMeta(session)?.worktreeReleased, undefined);
        assert.equal(readFileSync(join(kept, "app.ts"), "utf8"), `export const v = "${flag}";\n`);
        assert.equal(gitIn(kept, "ls-files", "-v", "app.ts"), `${tag} app.ts`);
    }

    const runBarrierRace = async (
        title: string,
        key: string,
        onBarrier: (session: ConversationId) => Promise<void>,
    ) => {
        const worker = await startFinishedWorker(app, lead.id, title, key);
        const treePath = app.sessionMeta(worker.session)!.worktree!.path;
        let ran = false;

        app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest(async (sessionId) => {
            if (sessionId === Number(worker.session)) {
                ran = true;
                await onBarrier(worker.session);
            }
        });

        await archiveWorker(app, lead.id, worker, `arch-${key}`);
        await until(() => ran, `${title} barrier hook executed`);
        await sleep(60);
        app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest(undefined);
        assert.equal(existsSync(treePath), true);
        assert.equal(app.sessionMeta(worker.session)?.worktreeReleased, undefined);
    };

    const waitShellTerminal = (taskId: number, label: string) =>
        until(
            async () =>
                (await app.harness.getTask(taskId as never, context))?.state.status === "terminal",
            label,
        );

    const shellWorker = await startFinishedWorker(app, lead.id, "Active Shell", "shell-1");
    const shellPath = app.sessionMeta(shellWorker.session)!.worktree!.path;
    const [script, marker, go, out] = ["hold.mjs", "started", "go", "out"].map((f) =>
        join(base, f),
    ) as [string, string, string, string];

    writeFileSync(
        script,
        "import fs from 'node:fs';const [m,g,o]=process.argv.slice(2);fs.writeFileSync(m,fs.readFileSync('app.ts'));const t=setInterval(()=>{if(!fs.existsSync(g))return;clearInterval(t);try{fs.writeFileSync(o,fs.readFileSync('app.ts'))}catch(e){fs.writeFileSync(o,e.code)}},15);setTimeout(()=>clearInterval(t),8000).unref();",
    );
    const { taskId: shellTaskId } = await app.shell.start(shellWorker.session, owner(app), {
        command: `node ${script} ${marker} ${go} ${out}`,
    });

    await until(() => existsSync(marker), "Pocket shell entered");
    await archiveWorker(app, lead.id, shellWorker, "arch-shell-1");
    await until(
        () => !app.sessionMeta(shellWorker.session)?.worktreeReleaseHandoff,
        "shell worker handoff settled",
    );
    const shellPathKept = existsSync(shellPath);

    writeFileSync(go, "1");
    await until(() => existsSync(out), "Pocket shell finished");
    await waitShellTerminal(shellTaskId, "Pocket shell task settled");
    assert.equal(shellPathKept, true, "active Pocket shell checkout must stay");
    assert.equal(app.sessionMeta(shellWorker.session)?.worktreeReleased, undefined);
    assert.equal(readFileSync(out, "utf8"), REPO_FILES["app.ts"]);

    const movedShellWorker = await startFinishedWorker(app, lead.id, "Moved Shell", "shell-move-1");
    const movedShellPath = app.sessionMeta(movedShellWorker.session)!.worktree!.path;
    const movedAlias = join(base, "current");

    try {
        symlinkSync(movedShellPath, movedAlias, "junction");
    } catch {}

    const mover = await app.commands.createSession(owner(app), {
        cwd: existsSync(movedAlias) ? movedAlias : movedShellPath,
        title: "Shell Mover",
    });
    const [m2, g2, o2] = ["m2", "g2", "o2"].map((f) => join(base, f)) as [string, string, string];
    const { taskId: movedTaskId } = await app.shell.start(mover.id, owner(app), {
        command: `node ${script} ${m2} ${g2} ${o2}`,
    });

    await until(() => existsSync(m2), "other session Pocket shell entered");
    await app.commands.configure(mover.id, owner(app), { cwd: repo });

    if (existsSync(movedAlias)) {
        renameSync(movedAlias, join(base, "previous"));
        symlinkSync(repo, movedAlias, "junction");
    }

    await archiveWorker(app, lead.id, movedShellWorker, "arch-shell-move-1");
    await until(
        () => !app.sessionMeta(movedShellWorker.session)?.worktreeReleaseHandoff,
        "moved shell handoff settled",
    );
    const movedShellKept = existsSync(movedShellPath);

    writeFileSync(g2, "1");
    await until(() => existsSync(o2), "moved Pocket shell finished");
    await waitShellTerminal(movedTaskId, "moved Pocket shell task settled");
    assert.equal(movedShellKept, true, "execution cwd must stay protected after session moves");
    assert.equal(app.sessionMeta(movedShellWorker.session)?.worktreeReleased, undefined);
    assert.equal(readFileSync(o2, "utf8"), REPO_FILES["app.ts"]);

    await runBarrierRace("Race Unarch", "race-unarch-1", (s) =>
        setArchived(app, s, false).then(() => {}),
    );
    await runBarrierRace("Race Shell", "race-shell-1", async (s) => {
        const { taskId } = await app.shell.start(s, owner(app), { command: "pwd" });

        await waitShellTerminal(taskId, "late Pocket shell settled");
    });
    await runBarrierRace("Race Disable", "race-dis-1", () =>
        app.setWorktreeCleanupOnComplete(owner(app), false),
    );
});

test("durable cancellation prevents revival across re-enable and reopen, allows fresh re-archive, and preserves valid interrupted grace", async (t) => {
    const { dataDir, repo, app, lead } = await setupSuite(t, "pp-5-cancel-", { graceMs: 200 });

    const followUp = await startFinishedWorker(app, lead.id, "FollowUp", "fu-1");
    const followUpPath = app.sessionMeta(followUp.session)!.worktree!.path;

    await archiveWorker(app, lead.id, followUp, "arch-fu1");
    await app.linkedSessions.send(
        lead.id,
        { to: followUp.address, message: "extra follow-up" },
        "fu-send-1",
    );
    await waitWorkerIdle(app, followUp.session, "follow-up worker replied");
    assert.equal(app.sessionMeta(followUp.session)?.archived, true);
    assert.equal(app.sessionMeta(followUp.session)?.worktreeReleaseHandoff, undefined);

    const disabledDuringGrace = await startFinishedWorker(app, lead.id, "DisableGrace", "dg-1");
    const disabledDuringGracePath = app.sessionMeta(disabledDuringGrace.session)!.worktree!.path;

    await archiveWorker(app, lead.id, disabledDuringGrace, "arch-dg1");
    await app.setWorktreeCleanupOnComplete(owner(app), false);

    await app.setWorktreeCleanupOnComplete(owner(app), true);
    const archivedWhileOff = await startFinishedWorker(app, lead.id, "ArchOff", "ao-1");
    const archivedWhileOffPath = app.sessionMeta(archivedWhileOff.session)!.worktree!.path;

    await app.setWorktreeCleanupOnComplete(owner(app), false);
    await archiveWorker(app, lead.id, archivedWhileOff, "arch-ao1");
    assert.equal(app.sessionMeta(archivedWhileOff.session)?.worktreeReleaseHandoff, undefined);

    await app.setWorktreeCleanupOnComplete(owner(app), true);
    const skippedOnce = await startFinishedWorker(app, lead.id, "SkipOnce", "so-1");
    const skippedOncePath = app.sessionMeta(skippedOnce.session)!.worktree!.path;
    const skipFile = join(skippedOncePath, "once.ignored");

    writeFileSync(skipFile, "keep\n");
    await app.close();

    const app2 = await openTestApp(t, dataDir, repo, 25);

    await archiveWorker(app2, lead.id, skippedOnce, "arch-so1");
    await until(
        () => app2.sessionMeta(skippedOnce.session)?.worktreeReleaseHandoff === undefined,
        "skipped worker handoff consumed",
    );
    assert.equal(existsSync(skippedOncePath), true);
    rmSync(skipFile);

    await app2.setWorktreeCleanupOnComplete(owner(app2), false);
    await app2.close();

    const reopenedOff = await openTestApp(t, dataDir, repo, 25);

    assert.equal(reopenedOff.config.worktreeCleanupOnComplete, false);
    await sleep(80);
    await reopenedOff.setWorktreeCleanupOnComplete(owner(reopenedOff), true);
    await sleep(80);

    const validGrace = await startFinishedWorker(reopenedOff, lead.id, "ValidGrace", "vg-1");
    const validGracePath = reopenedOff.sessionMeta(validGrace.session)!.worktree!.path;

    await archiveWorker(reopenedOff, lead.id, validGrace, "arch-vg1");
    await reopenedOff.close();

    const reopenedOn = await openTestApp(t, dataDir, repo, 25);

    await waitReleased(
        reopenedOn,
        validGrace.session,
        "valid interrupted grace recovered and released",
    );
    assert.equal(existsSync(validGracePath), false);

    await sleep(100);

    for (const [worker, wtPath] of [
        [followUp, followUpPath],
        [disabledDuringGrace, disabledDuringGracePath],
        [archivedWhileOff, archivedWhileOffPath],
        [skippedOnce, skippedOncePath],
    ] as const) {
        assert.equal(existsSync(wtPath), true);
        assert.equal(reopenedOn.sessionMeta(worker.session)?.worktreeReleased, undefined);
    }

    await archiveWorker(reopenedOn, lead.id, followUp, "arch-fu2");
    await waitReleased(
        reopenedOn,
        followUp.session,
        "fresh archive after follow-up released worker cleanly",
    );
    assert.equal(existsSync(followUpPath), false);
});

test("in-flight cancellation aborts active checks and post-isolation waits on rapid off/on, team send, and unarchive", async (t) => {
    const { app, lead } = await setupSuite(t, "pp-5-inflight-", { graceMs: 15 });

    const runHeldInLock = async (
        title: string,
        key: string,
        whileHeld: (worker: Awaited<ReturnType<typeof startFinishedWorker>>) => Promise<void>,
    ) => {
        const worker = await startFinishedWorker(app, lead.id, title, key);
        const treePath = app.sessionMeta(worker.session)!.worktree!.path;
        const gate = createGate();

        app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest(async (sessionId) => {
            if (sessionId === Number(worker.session)) {
                await gate.hold();
            }
        });

        await archiveWorker(app, lead.id, worker, `arch-${key}`);
        await gate.entered;
        await whileHeld(worker);
        gate.release();
        await sleep(100);
        app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest(undefined);
        assert.equal(existsSync(treePath), true);
        assert.equal(app.sessionMeta(worker.session)?.worktreeReleased, undefined);
    };

    await runHeldInLock("InFlightToggle", "ift-1", async () => {
        await app.setWorktreeCleanupOnComplete(owner(app), false);
        await app.setWorktreeCleanupOnComplete(owner(app), true);
    });

    await runHeldInLock("InFlightSend", "ifs-1", async (worker) => {
        await app.linkedSessions.send(
            lead.id,
            { to: worker.address, message: "follow up during check" },
            "ifs-send-1",
        );
        await waitWorkerIdle(
            app,
            worker.session,
            "in-flight send worker finished and went idle again",
        );
    });

    const postIsoWorker = await startFinishedWorker(app, lead.id, "PostIsoCancel", "pic-1");
    const postIsoTree = app.sessionMeta(postIsoWorker.session)!.worktree!;
    const origIno = lstatSync(postIsoTree.path).ino;
    let observedIsolatedPath = "";

    app.sessionCleanup.autoWorktreeCleanup.setAfterIsolateHookForTest(
        async (sessionId, isolatedPath) => {
            if (sessionId === Number(postIsoWorker.session)) {
                observedIsolatedPath = isolatedPath;
                assert.equal(existsSync(isolatedPath), true);
                assert.equal(existsSync(postIsoTree.path), false);
                await setArchived(app, postIsoWorker.session, false);
            }
        },
    );

    await archiveWorker(app, lead.id, postIsoWorker, "arch-pic1");
    await until(() => observedIsolatedPath !== "", "post-isolation hook ran");
    await until(
        () =>
            existsSync(postIsoTree.path) &&
            app.sessionMeta(postIsoWorker.session)?.worktreeReleased === undefined,
        "post-isolation unarchive restored original worktree",
    );
    app.sessionCleanup.autoWorktreeCleanup.setAfterIsolateHookForTest(undefined);
    assert.equal(existsSync(observedIsolatedPath), false);
    assert.equal(lstatSync(postIsoTree.path).ino, origIno);
    assert.equal(
        gitIn(postIsoTree.path, "symbolic-ref", "-q", "HEAD"),
        `refs/heads/${postIsoTree.branch}`,
    );
});

test("late Git races (ignored file after 2nd status and detached commits before/after 2nd status) survive intact with Git registration", async (t) => {
    const { base, repo, app, lead } = await setupSuite(t, "pp-5-race-", { graceMs: 20 });
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const binDir = join(base, "bin");
    const stateDir = join(base, "race-state");

    mkdirSync(binDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const wIgnored = await startFinishedWorker(app, lead.id, "RaceIgnored", "ri-1");
    const wDetBefore = await startFinishedWorker(app, lead.id, "RaceDetBefore", "rdb-1");
    const wDetAfter = await startFinishedWorker(app, lead.id, "RaceDetAfter", "rda-1");

    const tIgnored = app.sessionMeta(wIgnored.session)!.worktree!;
    const tDetBefore = app.sessionMeta(wDetBefore.session)!.worktree!;
    const tDetAfter = app.sessionMeta(wDetAfter.session)!.worktree!;
    const inoIgnored = lstatSync(tIgnored.path).ino;
    const inoDetBefore = lstatSync(tDetBefore.path).ino;
    const inoDetAfter = lstatSync(tDetAfter.path).ino;

    // Private PATH wrapper running real `git` verbatim and injecting the 3 exact timed races.
    const wrapper = join(binDir, "git");

    writeFileSync(
        wrapper,
        `#!/usr/bin/env bash
set -euo pipefail
REAL_GIT=${JSON.stringify(realGit)}
STATE=${JSON.stringify(stateDir)}
W_IGN=${JSON.stringify(tIgnored.path)}
W_DB=${JSON.stringify(tDetBefore.path)}
W_DA=${JSON.stringify(tDetAfter.path)}
CWD="$(pwd -P)"

is_status=0
is_symref=0
for arg in "$@"; do
    if [ "$arg" = "status" ]; then is_status=1; fi
    if [ "$arg" = "symbolic-ref" ]; then is_symref=1; fi
done

set +e
"$REAL_GIT" "$@"
RC=$?
set -e

if [ "$CWD" = "$W_IGN" ] && [ "$is_status" = "1" ]; then
    n=$(( $(cat "$STATE/ign.cnt" 2>/dev/null || echo 0) + 1 ))
    echo "$n" > "$STATE/ign.cnt"
    if [ "$n" = "2" ]; then
        printf 'late-ignored-proof\\n' > "$W_IGN/proof.ignored"
        touch "$STATE/ign.injected"
    fi
elif [ "$CWD" = "$W_DB" ] && [ "$is_symref" = "1" ]; then
    n=$(( $(cat "$STATE/db.cnt" 2>/dev/null || echo 0) + 1 ))
    echo "$n" > "$STATE/db.cnt"
    if [ "$n" = "2" ]; then
        "$REAL_GIT" -C "$W_DB" checkout -q --detach HEAD
        "$REAL_GIT" -C "$W_DB" commit --allow-empty -qm "detached-before-status"
        "$REAL_GIT" -C "$W_DB" rev-parse HEAD > "$STATE/db.sha"
    fi
elif [ "$CWD" = "$W_DA" ] && [ "$is_status" = "1" ]; then
    n=$(( $(cat "$STATE/da.cnt" 2>/dev/null || echo 0) + 1 ))
    echo "$n" > "$STATE/da.cnt"
    if [ "$n" = "2" ]; then
        "$REAL_GIT" -C "$W_DA" checkout -q --detach HEAD
        "$REAL_GIT" -C "$W_DA" commit --allow-empty -qm "detached-after-status"
        "$REAL_GIT" -C "$W_DA" rev-parse HEAD > "$STATE/da.sha"
    fi
fi

exit "$RC"
`,
    );
    chmodSync(wrapper, 0o755);

    const prevPath = process.env.PATH ?? "";

    process.env.PATH = `${binDir}:${prevPath}`;
    t.after(() => {
        process.env.PATH = prevPath;
    });

    try {
        await archiveWorker(app, lead.id, wIgnored, "arch-ri");
        await archiveWorker(app, lead.id, wDetBefore, "arch-rdb");
        await archiveWorker(app, lead.id, wDetAfter, "arch-rda");

        await until(
            () =>
                existsSync(join(stateDir, "ign.injected")) &&
                existsSync(join(stateDir, "db.sha")) &&
                existsSync(join(stateDir, "da.sha")),
            "all 3 timed Git races injected",
        );
        await until(
            () =>
                app.sessionMeta(wIgnored.session)?.worktreeReleaseHandoff === undefined &&
                app.sessionMeta(wDetBefore.session)?.worktreeReleaseHandoff === undefined &&
                app.sessionMeta(wDetAfter.session)?.worktreeReleaseHandoff === undefined,
            "all 3 release attempts completed and rolled back",
        );
    } finally {
        process.env.PATH = prevPath;
    }

    const list = gitIn(repo, "worktree", "list", "--porcelain");

    const assertSurvived = (session: ConversationId, wtPath: string, expectedIno: number) => {
        assert.equal(existsSync(wtPath), true);
        assert.equal(lstatSync(wtPath).ino, expectedIno);
        assert.equal(app.sessionMeta(session)?.worktreeReleased, undefined);
        assert.equal(app.sessionMeta(session)?.worktree?.path, wtPath);
        assert.ok(list.includes(`worktree ${wtPath}`));
    };

    assertSurvived(wIgnored.session, tIgnored.path, inoIgnored);
    assert.equal(
        readFileSync(join(tIgnored.path, "proof.ignored"), "utf8"),
        "late-ignored-proof\n",
    );

    assertSurvived(wDetBefore.session, tDetBefore.path, inoDetBefore);
    assert.equal(
        gitIn(tDetBefore.path, "rev-parse", "HEAD"),
        readFileSync(join(stateDir, "db.sha"), "utf8").trim(),
    );

    assertSurvived(wDetAfter.session, tDetAfter.path, inoDetAfter);
    assert.equal(
        gitIn(tDetAfter.path, "rev-parse", "HEAD"),
        readFileSync(join(stateDir, "da.sha"), "utf8").trim(),
    );
});

test("crash recovery handles interrupted isolation, reoccupied original path, offline or tampered external root, and verified post-remove finalization", async (t) => {
    const base = makeTempDir(t, "pp-5-recov-");
    const overrideParent = join(base, "ext-drive");

    mkdirSync(overrideParent, { recursive: true });
    const dataDir = join(base, "data");
    const repo = initWorktreeRepo(join(base, "repo"), REPO_FILES);
    const app = await openTestApp(t, dataDir, repo, 500, overrideParent);
    const lead = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Lead" },
        MODEL_OPT,
    );

    await say(app, lead.id, "ready");

    const prepareWorker = async (title: string, key: string, suffix: string) => {
        const worker = await startFinishedWorker(app, lead.id, title, key);
        const tree = app.sessionMeta(worker.session)!.worktree!;
        const proof = app.managedStorage.captureWorktree(tree.path);
        const iso = join(dirname(tree.path), `.releasing-${basename(tree.path)}-${suffix}`);

        assert.equal(proof.state, "verified");

        return { worker, tree, proof, iso, ino: lstatSync(tree.path).ino };
    };

    const rRestore = await prepareWorker("RecovRestore", "rr-1", "111111");

    writeFileSync(join(rRestore.tree.path, "survive.ignored"), "keep-through-crash\n");
    gitIn(repo, "worktree", "move", rRestore.tree.path, rRestore.iso);

    const rReocc = await prepareWorker("RecovReocc", "ro-1", "222222");

    gitIn(repo, "worktree", "move", rReocc.tree.path, rReocc.iso);
    mkdirSync(rReocc.tree.path, { mode: 0o700 });
    writeFileSync(join(rReocc.tree.path, "occupant.txt"), "do-not-overwrite\n");

    const rGone = await prepareWorker("RecovGone", "rg-1", "333333");

    gitIn(repo, "worktree", "move", rGone.tree.path, rGone.iso);
    gitIn(repo, "worktree", "remove", rGone.iso);

    const rOffline = await prepareWorker("RecovOffline", "rof-1", "444444");
    const extRoot = dirname(rOffline.tree.path);

    assert.equal(rOffline.proof.version, 2);

    await app.harness.commit(async (tx) => {
        const items = (await tx.doc(SessionsDoc)).items;

        for (const [entry, token] of [
            [rRestore, "tok-restore"],
            [rReocc, "tok-reocc"],
            [rGone, "tok-gone"],
            [rOffline, "tok-offline"],
        ] as const) {
            const meta = items[String(entry.worker.session)]!;

            meta.archived = true;
            meta.worktreeReleased = {
                branch: entry.tree.branch,
                source: entry.tree.source,
                at: app.now(),
                state: "releasing",
                isolatedPath: entry.iso,
                proof: entry.proof,
                handoffToken: token,
            };
        }
    }, context);
    await app.close();

    const parkedRoot = `${extRoot}.offline`;

    renameSync(extRoot, parkedRoot);
    const offlineApp = await openTestApp(t, dataDir, repo, 500, overrideParent);

    for (const entry of [rGone, rOffline]) {
        assert.equal(
            offlineApp.sessionMeta(entry.worker.session)?.worktreeReleased?.state,
            "releasing",
        );
        assert.notEqual(offlineApp.sessionMeta(entry.worker.session)?.worktree, undefined);
    }

    await offlineApp.close();

    renameSync(parkedRoot, extRoot);
    const markerPath = join(extRoot, WORKTREE_ROOT_MARKER);
    const originalMarker = readFileSync(markerPath, "utf8");

    writeFileSync(markerPath, JSON.stringify({ version: 1, token: "tampered" }));
    const tamperedApp = await openTestApp(t, dataDir, repo, 500, overrideParent);

    for (const entry of [rGone, rRestore]) {
        assert.equal(
            tamperedApp.sessionMeta(entry.worker.session)?.worktreeReleased?.state,
            "releasing",
        );
    }

    assert.equal(existsSync(rRestore.iso), true);
    await tamperedApp.close();

    writeFileSync(markerPath, originalMarker);
    const recovered = await openTestApp(t, dataDir, repo, 500, overrideParent);

    assert.equal(existsSync(rRestore.tree.path), true);
    assert.equal(existsSync(rRestore.iso), false);
    assert.equal(lstatSync(rRestore.tree.path).ino, rRestore.ino);
    assert.equal(
        readFileSync(join(rRestore.tree.path, "survive.ignored"), "utf8"),
        "keep-through-crash\n",
    );
    assert.equal(recovered.sessionMeta(rRestore.worker.session)?.worktreeReleased, undefined);
    assert.equal(
        gitIn(rRestore.tree.path, "symbolic-ref", "-q", "HEAD"),
        `refs/heads/${rRestore.tree.branch}`,
    );

    assert.equal(
        readFileSync(join(rReocc.tree.path, "occupant.txt"), "utf8"),
        "do-not-overwrite\n",
    );
    assert.equal(existsSync(rReocc.iso), true);
    assert.equal(
        recovered.sessionMeta(rReocc.worker.session)?.worktreeReleased?.state,
        "releasing",
    );

    assert.equal(recovered.sessionMeta(rGone.worker.session)?.worktree, undefined);
    assert.equal(recovered.sessionMeta(rGone.worker.session)?.worktreeReleased?.state, "released");
    assert.notEqual(recovered.cwdOf(rGone.worker.session), rGone.tree.source);

    assert.equal(existsSync(rOffline.tree.path), true);
    assert.equal(recovered.sessionMeta(rOffline.worker.session)?.worktreeReleased, undefined);

    rmSync(rReocc.tree.path, { recursive: true, force: true });

    for (const force of [false, true]) {
        await assert.rejects(
            recovered.commands.removeWorktree(rReocc.worker.session, owner(recovered), force),
            expectHttpStatus(409, /recovery/i),
        );
    }

    const rReoccRemove = await recovered.sessionCleanup.remove(owner(recovered).id, [
        Number(rReocc.worker.session),
    ]);

    assert.equal(rReoccRemove[0]?.done, false);
    await recovered.close();
    const restoredReocc = await openTestApp(t, dataDir, repo, 500, overrideParent);

    assert.equal(existsSync(rReocc.tree.path) && !existsSync(rReocc.iso), true);
    assert.equal(restoredReocc.sessionMeta(rReocc.worker.session)?.worktreeReleased, undefined);
});

test("startup recovery continues past 16 persisted handoffs after restart while honoring cancellation", async (t) => {
    const { dataDir, repo, app, lead } = await setupSuite(t, "pp-g36-recov-", { graceMs: 300_000 });
    const workers = [];

    for (let i = 0; i < 18; i++) {
        const worker = await startFinishedWorker(app, lead.id, `Recov ${i}`, `g36-w-${i}`);
        const wtPath = app.sessionMeta(worker.session)!.worktree!.path;

        await archiveWorker(app, lead.id, worker, `g36-a-${i}`);
        workers.push({ session: worker.session, wtPath });
    }

    await app.close();

    const reopened = await openTestApp(t, dataDir, repo, 300);
    const workerIds = new Set(workers.map((w) => Number(w.session)));
    const cancelledId = reopened.sessions().find((s) => workerIds.has(s.id))!.id;
    const cancelled = workers.find((w) => Number(w.session) === cancelledId)!;
    const expected = workers.filter((w) => w !== cancelled);

    await setArchived(reopened, cancelled.session, false);
    await until(
        () =>
            expected.every(
                (w) => reopened.sessionMeta(w.session)?.worktreeReleased?.state === "released",
            ),
        "all 17 remaining recovered workers released across bounded waves",
        60_000,
    );

    assert.equal(existsSync(cancelled.wtPath), true);
    assert.equal(reopened.sessionMeta(cancelled.session)?.worktreeReleased, undefined);

    for (const w of expected) {
        assert.equal(existsSync(w.wtPath), false);
    }
});
