import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import { WORKTREE_ROOT_MARKER } from "../src/server/worktree-storage.ts";
import { context, fakeTab, owner, say, scriptedModel, until } from "./helpers.ts";

const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function makeTempDir(t: TestContext, prefix: string): string {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));

    t.after(() => rmSync(dir, { recursive: true, force: true }));

    return dir;
}

function initRepo(dir: string): string {
    mkdirSync(dir, { recursive: true });
    gitIn(dir, "init", "-q");
    gitIn(dir, "config", "core.autocrlf", "false");
    gitIn(dir, "config", "user.email", "test@example.com");
    gitIn(dir, "config", "user.name", "Tester");
    writeFileSync(join(dir, ".gitignore"), "dist/\n.env\n*.ignored\n");
    writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-qm", "init");

    return realpathSync.native(dir);
}

async function openTestApp(
    t: TestContext,
    dataDir: string,
    defaultCwd: string,
    graceMs = 25,
    extra: { worktreesDir?: string } = {},
): Promise<PocketApp> {
    const faux = scriptedModel();
    const app = await PocketApp.open({
        dataDir,
        defaultCwd,
        supervised: false,
        browser: null,
        worktreeCompletionGraceMs: graceMs,
        ...(extra.worktreesDir === undefined ? {} : { worktreesDir: extra.worktreesDir }),
        configureModels: (models) => models.registerNativeProvider(faux.provider),
        log: () => {},
    });

    t.after(() => app.close());
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };

    return app;
}

async function startPrivateHttp(t: TestContext, app: PocketApp): Promise<{ base: string }> {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.2", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.2", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();

    assert.ok(address && typeof address === "object");

    return { base: `http://127.0.0.2:${address.port}` };
}

function authHeaders(token: string): Record<string, string> {
    return {
        authorization: `Bearer ${token}`,
        "x-pocket": "1",
        "content-type": "application/json",
    };
}

async function startFinishedWorker(
    app: PocketApp,
    leadId: Awaited<ReturnType<PocketApp["commands"]["createSession"]>>["id"],
    title: string,
    key: string,
    worktree = true,
) {
    const started = await app.linkedSessions.start(
        leadId,
        { title, message: `complete ${title}`, worktree },
        key,
    );

    await until(
        () => !app.isBusy(started.session) && !app.linkedSessions.hasPendingReport(started.session),
        `${title} finished and reported`,
    );

    return started;
}

test("team archive releases stamped linked-worker worktree with active parent, keeps branch/transcript, blocks resumed execution before/after reopen, and recovers safely from crash", async (t) => {
    const base = makeTempDir(t, "pp-4a-main-");
    const dataDir = join(base, "data");
    const repo = initRepo(join(base, "repo"));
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

    // Setting endpoint enforces owner-only + boolean + broadcasts hello.
    const { base: url } = await startPrivateHttp(t, app);

    assert.equal(
        (
            await fetch(`${url}/api/settings`, {
                method: "POST",
                headers: authHeaders(guest.token),
                body: JSON.stringify({ worktreeCleanupOnComplete: false }),
            })
        ).status,
        403,
    );
    assert.equal(
        (
            await fetch(`${url}/api/settings`, {
                method: "POST",
                headers: authHeaders(app.config.ownerToken),
                body: JSON.stringify({ worktreeCleanupOnComplete: "no" }),
            })
        ).status,
        400,
    );

    // Create active owner lead session in its own worktree and give it a completed turn.
    const lead = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Lead", worktree: true },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    await say(app, lead.id, "start lead");
    const leadTree = app.sessionMeta(lead.id)!.worktree!;

    assert.equal(app.sessionMeta(lead.id)?.worktreeAutoRelease, undefined);

    // Start linked worker with its own worktree.
    const worker = await startFinishedWorker(app, lead.id, "Worker A", "worker-a-1", true);
    const workerMeta = app.sessionMeta(worker.session)!;
    const workerTree = workerMeta.worktree!;

    assert.equal(workerMeta.worktreeAutoRelease, true);
    assert.equal(app.sessionMeta(lead.id)?.worktreeAutoReleaseDisqualified, true);
    assert.equal(app.sessionMeta(lead.id)?.worktreeAutoRelease, undefined);

    // Make a committed change on the worker's branch so we verify commit + branch retention.
    writeFileSync(join(workerTree.path, "feature.ts"), "export const ok = true;\n");
    gitIn(workerTree.path, "add", "feature.ts");
    gitIn(workerTree.path, "commit", "-qm", "worker commit");
    const commitSha = gitIn(workerTree.path, "rev-parse", "HEAD");

    // Report/turn end alone does NOT release the checkout while unarchived.
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(existsSync(workerTree.path), true);

    // Explicit `team archive` handoff while lead remains OPEN and ACTIVE.
    await app.linkedSessions.archive(
        lead.id,
        { to: worker.address, archived: true },
        "archive-worker-a",
    );

    await until(
        () => app.sessionMeta(worker.session)?.worktreeReleased?.state === "released",
        "worker worktree released after grace",
    );

    // Folder gone; lead worktree untouched; branch + commit + transcript intact; cwd NOT switched to source.
    assert.equal(existsSync(workerTree.path), false);
    assert.equal(existsSync(leadTree.path), true);
    assert.equal(app.sessionMeta(worker.session)?.worktree, undefined);
    assert.equal(app.sessionMeta(worker.session)?.worktreeReleased?.branch, workerTree.branch);
    assert.notEqual(app.cwdOf(worker.session), repo);
    assert.notEqual(app.cwdOf(worker.session), leadTree.path);
    assert.equal(gitIn(repo, "rev-parse", `refs/heads/${workerTree.branch}`), commitSha);

    const history = await app.transcripts.history(worker.session, Number.MAX_SAFE_INTEGER);

    assert.ok(history.length > 0, "transcript remains inspectable");

    // Central fail-closed guard blocks submit, team send, shell, schedules, configure cwd, and envFor.
    const expectReleased409 = (error: unknown) =>
        (error as { status?: number; message?: string }).status === 409 &&
        ((error as { message?: string }).message ?? "").includes(workerTree.branch);

    await assert.rejects(
        app.commands.submit(worker.session, owner(app), {
            text: "continue",
            requestId: "released-submit-1",
        }),
        expectReleased409,
    );
    await assert.rejects(
        app.linkedSessions.send(
            lead.id,
            { to: worker.address, message: "follow up" },
            "released-send-1",
        ),
        expectReleased409,
    );
    await assert.rejects(
        app.shell.start(worker.session, owner(app), { command: "pwd" }),
        expectReleased409,
    );
    await assert.rejects(
        app.commands.configure(worker.session, owner(app), { cwd: repo }),
        expectReleased409,
    );
    assert.throws(() => app.envFor(worker.session), expectReleased409);

    // Reopen PocketApp: fail-closed guard persists; simulate mid-release crash recovery + bounded startup recovery.
    const crashWorker = await startFinishedWorker(app, lead.id, "Crash Worker", "crash-w-1", true);
    const crashTree = app.sessionMeta(crashWorker.session)!.worktree!;

    // Simulate crash right after Phase 1 committed `state: "releasing"` and git removed the directory.
    gitIn(repo, "worktree", "remove", crashTree.path);
    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(crashWorker.session)]!;

        meta.archived = true;
        meta.worktreeReleased = {
            branch: crashTree.branch,
            source: crashTree.source,
            at: app.now(),
            state: "releasing",
        };
    }, context);

    // Also archive a second stamped worker and close immediately before grace fires (tests bounded startup recovery).
    const recoverWorker = await startFinishedWorker(
        app,
        lead.id,
        "Recover Worker",
        "recover-w-1",
        true,
    );
    const recoverTree = app.sessionMeta(recoverWorker.session)!.worktree!;

    await app.commands.updateSession(recoverWorker.session, owner(app), { archived: true });
    await app.close();

    const reopened = await openTestApp(t, dataDir, repo, 25);

    // Released worker stays blocked after reopen, and inspection + session deletion still succeed.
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
    await reopened.commands.updateSession(worker.session, owner(reopened), { archived: false });
    await reopened.commands.updateSession(worker.session, owner(reopened), { archived: true });
    const removed = await reopened.sessionCleanup.remove(owner(reopened).id, [
        Number(worker.session),
    ]);

    assert.equal(removed[0]?.done, true);
    assert.equal(reopened.sessionMeta(worker.session), undefined);

    // Crash-recovered worker finalized as `released` WITHOUT falling back to `worktree.source`!
    assert.equal(reopened.sessionMeta(crashWorker.session)?.worktree, undefined);
    assert.equal(reopened.sessionMeta(crashWorker.session)?.worktreeReleased?.state, "released");
    assert.notEqual(reopened.cwdOf(crashWorker.session), crashTree.source);

    // Bounded startup recovery completed the archived stamped worker whose grace window was cut off.
    await until(
        () => reopened.sessionMeta(recoverWorker.session)?.worktreeReleased?.state === "released",
        "startup recovery released stamped archived worker",
    );
    assert.equal(existsSync(recoverTree.path), false);
    assert.equal(existsSync(leadTree.path), true);
});

test("protects parent, ordinary, legacy, shared-folder, non-owner, disabled-at-creation, lead-archived, and persistently disqualified workers", async (t) => {
    const base = makeTempDir(t, "pp-4a-prot-");
    const dataDir = join(base, "data");
    const repo = initRepo(join(base, "repo"));
    const app = await openTestApp(t, dataDir, repo, 20);
    const guest = app.config.addUser("Guest", "guest");

    // 1. Ordinary session with worktree archived -> never released.
    const ordinary = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Ordinary", worktree: true },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    await say(app, ordinary.id, "hi");
    const ordinaryTree = app.sessionMeta(ordinary.id)!.worktree!;

    await app.commands.updateSession(ordinary.id, owner(app), { archived: true });

    // 2. Lead session with worktree + child worker: archiving the LEAD releases NEITHER lead nor child!
    const lead = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Lead", worktree: true },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    await say(app, lead.id, "hi lead");
    const leadTree = app.sessionMeta(lead.id)!.worktree!;
    const openChild = await startFinishedWorker(app, lead.id, "Open Child", "open-child-1", true);
    const openChildTree = app.sessionMeta(openChild.session)!.worktree!;

    await app.commands.updateSession(lead.id, owner(app), { archived: true });

    // 3. Legacy linked worker (has `linkedFrom`, lacks forward-only `worktreeAutoRelease` stamp) -> never released.
    const legacy = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Legacy", worktree: true },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    await say(app, legacy.id, "legacy work");
    const legacyTree = app.sessionMeta(legacy.id)!.worktree!;

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(legacy.id)]!.linkedFrom = { id: Number(lead.id) };
    }, context);
    await app.commands.updateSession(legacy.id, owner(app), { archived: true });

    // 4. Shared-folder linked worker (`worktree: false`) -> never removes repo.
    const sharedWorker = await startFinishedWorker(
        app,
        lead.id,
        "Shared Worker",
        "shared-w-1",
        false,
    );

    await app.commands.updateSession(sharedWorker.session, owner(app), { archived: true });

    // 5. Guest-owned linked worker -> never stamped or released.
    const guestLead = await app.commands.createSession(
        guest.user,
        { cwd: repo, title: "Guest Lead" },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    await app.commands.submit(guestLead.id, guest.user, {
        text: "guest lead hello",
        requestId: "g-lead-1",
    });
    await until(() => !app.isBusy(guestLead.id), "guest lead finished");
    const guestWorker = await startFinishedWorker(
        app,
        guestLead.id,
        "Guest Worker",
        "guest-w-1",
        true,
    );
    const guestWorkerTree = app.sessionMeta(guestWorker.session)!.worktree!;

    assert.equal(app.sessionMeta(guestWorker.session)?.worktreeAutoRelease, undefined);
    await app.commands.updateSession(guestWorker.session, owner(app), { archived: true });

    // 6. Worker created while `worktreeCleanupOnComplete` is OFF -> not stamped, stays even after re-enable.
    await app.setWorktreeCleanupOnComplete(owner(app), false);
    const createdWhileOff = await startFinishedWorker(
        app,
        lead.id,
        "Created Off",
        "created-off-1",
        true,
    );
    const createdWhileOffTree = app.sessionMeta(createdWhileOff.session)!.worktree!;

    assert.equal(app.sessionMeta(createdWhileOff.session)?.worktreeAutoRelease, undefined);
    await app.setWorktreeCleanupOnComplete(owner(app), true);
    await app.commands.updateSession(createdWhileOff.session, owner(app), { archived: true });

    // 7. Persistently disqualified worker (acted as a parent, even after child disappears) -> never released.
    const disqualified = await startFinishedWorker(app, lead.id, "Disqualified", "disq-1", true);
    const disqTree = app.sessionMeta(disqualified.session)!.worktree!;

    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(disqualified.session)]!;

        meta.worktreeAutoReleaseDisqualified = true;
    }, context);
    await app.commands.updateSession(disqualified.session, owner(app), { archived: true });

    await new Promise((resolve) => setTimeout(resolve, 120));

    assert.equal(existsSync(ordinaryTree.path), true);
    assert.equal(existsSync(leadTree.path), true);
    assert.equal(existsSync(openChildTree.path), true);
    assert.equal(existsSync(legacyTree.path), true);
    assert.equal(existsSync(repo), true);
    assert.equal(existsSync(guestWorkerTree.path), true);
    assert.equal(existsSync(createdWhileOffTree.path), true);
    assert.equal(existsSync(disqTree.path), true);
});

test("skips dirty, ignored, shared, and final-barrier unarchived/disabled worktrees without removing them", async (t) => {
    const base = makeTempDir(t, "pp-4a-safe-");
    const dataDir = join(base, "data");
    const repo = initRepo(join(base, "repo"));
    const app = await openTestApp(t, dataDir, repo, 20);

    const lead = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Lead" },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    await say(app, lead.id, "ready");

    // 1. Dirty tracked edit -> kept.
    const dirty = await startFinishedWorker(app, lead.id, "Dirty", "dirty-1", true);
    const dirtyTree = app.sessionMeta(dirty.session)!.worktree!;

    writeFileSync(join(dirtyTree.path, "app.ts"), "export const v = 999;\n");
    await app.linkedSessions.archive(lead.id, { to: dirty.address, archived: true }, "arch-dirty");

    // 2. Ignored file (cache/.env) -> kept (strict auto-cleanup policy).
    const ignored = await startFinishedWorker(app, lead.id, "Ignored", "ignored-1", true);
    const ignoredTree = app.sessionMeta(ignored.session)!.worktree!;

    mkdirSync(join(ignoredTree.path, "dist"), { recursive: true });
    writeFileSync(join(ignoredTree.path, "dist", "out.js"), "// built\n");
    await app.linkedSessions.archive(
        lead.id,
        { to: ignored.address, archived: true },
        "arch-ignored",
    );

    // 3. Another session working in the worker's worktree -> kept.
    const shared = await startFinishedWorker(app, lead.id, "Shared", "shared-1", true);
    const sharedTree = app.sessionMeta(shared.session)!.worktree!;

    await app.commands.createSession(owner(app), { cwd: sharedTree.path, title: "Occupant" });
    await app.linkedSessions.archive(
        lead.id,
        { to: shared.address, archived: true },
        "arch-shared",
    );

    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(existsSync(dirtyTree.path), true);
    assert.equal(existsSync(ignoredTree.path), true);
    assert.equal(existsSync(sharedTree.path), true);

    // 4. Final-barrier race A: unarchive worker right inside `withRepoLock` -> aborted, worktree stays!
    const unarch = await startFinishedWorker(app, lead.id, "Race Unarch", "race-unarch-1", true);
    const unarchTree = app.sessionMeta(unarch.session)!.worktree!;
    let unarchHookRan = false;

    app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest(async (sessionId) => {
        if (sessionId === Number(unarch.session)) {
            unarchHookRan = true;
            await app.commands.updateSession(unarch.session, owner(app), { archived: false });
        }
    });

    await app.linkedSessions.archive(
        lead.id,
        { to: unarch.address, archived: true },
        "arch-race-unarch",
    );
    await until(() => unarchHookRan, "unarchive barrier hook executed");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(existsSync(unarchTree.path), true);
    assert.equal(app.sessionMeta(unarch.session)?.worktreeReleased, undefined);

    // 5. Final-barrier race B: disable `worktreeCleanupOnComplete` right inside `withRepoLock` -> aborted!
    const dis = await startFinishedWorker(app, lead.id, "Race Disable", "race-dis-1", true);
    const disTree = app.sessionMeta(dis.session)!.worktree!;
    let disHookRan = false;

    app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest(async (sessionId) => {
        if (sessionId === Number(dis.session)) {
            disHookRan = true;
            await app.setWorktreeCleanupOnComplete(owner(app), false);
        }
    });

    await app.linkedSessions.archive(lead.id, { to: dis.address, archived: true }, "arch-race-dis");
    await until(() => disHookRan, "disable barrier hook executed");
    await new Promise((resolve) => setTimeout(resolve, 60));
    app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest(undefined);
    assert.equal(existsSync(disTree.path), true);
    assert.equal(app.sessionMeta(dis.session)?.worktreeReleased, undefined);
});

test("durable cancellation prevents revival across re-enable and reopen, allows fresh re-archive, and preserves valid interrupted grace", async (t) => {
    const base = makeTempDir(t, "pp-5-cancel-");
    const dataDir = join(base, "data");
    const repo = initRepo(join(base, "repo"));
    const app = await openTestApp(t, dataDir, repo, 200);

    const lead = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Lead" },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    await say(app, lead.id, "ready");

    // 1. Worker A: archived, then receives `team send` and replies while still archived -> never revives on reopen.
    const followUp = await startFinishedWorker(app, lead.id, "FollowUp", "fu-1", true);
    const followUpTree = app.sessionMeta(followUp.session)!.worktree!;

    await app.linkedSessions.archive(lead.id, { to: followUp.address, archived: true }, "arch-fu1");
    await app.linkedSessions.send(
        lead.id,
        { to: followUp.address, message: "extra follow-up" },
        "fu-send-1",
    );
    await until(
        () =>
            !app.isBusy(followUp.session) && !app.linkedSessions.hasPendingReport(followUp.session),
        "follow-up worker replied",
    );
    assert.equal(app.sessionMeta(followUp.session)?.archived, true);
    assert.equal(app.sessionMeta(followUp.session)?.worktreeReleaseHandoff, undefined);

    // 2. Worker B: archived while enabled, then owner disables completion cleanup during grace -> never revives.
    const disabledDuringGrace = await startFinishedWorker(
        app,
        lead.id,
        "DisableGrace",
        "dg-1",
        true,
    );
    const disabledDuringGraceTree = app.sessionMeta(disabledDuringGrace.session)!.worktree!;

    await app.linkedSessions.archive(
        lead.id,
        { to: disabledDuringGrace.address, archived: true },
        "arch-dg1",
    );
    await app.setWorktreeCleanupOnComplete(owner(app), false);

    // 3. Worker C: created while enabled, archived while disabled -> never revives on re-enable + reopen.
    await app.setWorktreeCleanupOnComplete(owner(app), true);
    const archivedWhileOff = await startFinishedWorker(app, lead.id, "ArchOff", "ao-1", true);
    const archivedWhileOffTree = app.sessionMeta(archivedWhileOff.session)!.worktree!;

    await app.setWorktreeCleanupOnComplete(owner(app), false);
    await app.linkedSessions.archive(
        lead.id,
        { to: archivedWhileOff.address, archived: true },
        "arch-ao1",
    );
    assert.equal(app.sessionMeta(archivedWhileOff.session)?.worktreeReleaseHandoff, undefined);

    // 4. Worker D: skipped once due to ignored file -> handoff consumed, never re-arms on restart even if file deleted.
    await app.setWorktreeCleanupOnComplete(owner(app), true);
    const skippedOnce = await startFinishedWorker(app, lead.id, "SkipOnce", "so-1", true);
    const skippedOnceTree = app.sessionMeta(skippedOnce.session)!.worktree!;
    const skipFile = join(skippedOnceTree.path, "once.ignored");

    writeFileSync(skipFile, "keep\n");
    await app.close();

    // Reopen with short grace to let Worker D run and consume its handoff, then delete the ignored file.
    const app2 = await openTestApp(t, dataDir, repo, 25);

    await app2.linkedSessions.archive(
        lead.id,
        { to: skippedOnce.address, archived: true },
        "arch-so1",
    );
    await until(
        () => app2.sessionMeta(skippedOnce.session)?.worktreeReleaseHandoff === undefined,
        "skipped worker handoff consumed",
    );
    assert.equal(existsSync(skippedOnceTree.path), true);
    rmSync(skipFile);

    // Toggle off -> reopen disabled -> enable -> reopen enabled (exact Astra revival sequence).
    await app2.setWorktreeCleanupOnComplete(owner(app2), false);
    await app2.close();

    const reopenedOff = await openTestApp(t, dataDir, repo, 25);

    assert.equal(reopenedOff.config.worktreeCleanupOnComplete, false);
    await new Promise((resolve) => setTimeout(resolve, 80));
    await reopenedOff.setWorktreeCleanupOnComplete(owner(reopenedOff), true);
    await new Promise((resolve) => setTimeout(resolve, 80));

    // Also archive a fresh valid control worker right before close to verify interrupted-grace preservation.
    const validGrace = await startFinishedWorker(reopenedOff, lead.id, "ValidGrace", "vg-1", true);
    const validGraceTree = reopenedOff.sessionMeta(validGrace.session)!.worktree!;

    await reopenedOff.linkedSessions.archive(
        lead.id,
        { to: validGrace.address, archived: true },
        "arch-vg1",
    );
    await reopenedOff.close();

    const reopenedOn = await openTestApp(t, dataDir, repo, 25);

    // Valid interrupted-grace control releases cleanly.
    await until(
        () => reopenedOn.sessionMeta(validGrace.session)?.worktreeReleased?.state === "released",
        "valid interrupted grace recovered and released",
    );
    assert.equal(existsSync(validGraceTree.path), false);

    // None of the 4 cancelled / disabled / skipped workers revived!
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(existsSync(followUpTree.path), true);
    assert.equal(reopenedOn.sessionMeta(followUp.session)?.worktreeReleased, undefined);
    assert.equal(existsSync(disabledDuringGraceTree.path), true);
    assert.equal(reopenedOn.sessionMeta(disabledDuringGrace.session)?.worktreeReleased, undefined);
    assert.equal(existsSync(archivedWhileOffTree.path), true);
    assert.equal(reopenedOn.sessionMeta(archivedWhileOff.session)?.worktreeReleased, undefined);
    assert.equal(existsSync(skippedOnceTree.path), true);
    assert.equal(reopenedOn.sessionMeta(skippedOnce.session)?.worktreeReleased, undefined);

    // Worker A (follow-up) is NOT permanently disqualified: a fresh explicit archive releases it cleanly!
    await reopenedOn.linkedSessions.archive(
        lead.id,
        { to: followUp.address, archived: true },
        "arch-fu2",
    );
    await until(
        () => reopenedOn.sessionMeta(followUp.session)?.worktreeReleased?.state === "released",
        "fresh archive after follow-up released worker cleanly",
    );
    assert.equal(existsSync(followUpTree.path), false);
});

test("in-flight cancellation aborts active checks and post-isolation waits on rapid off/on, team send, and unarchive", async (t) => {
    const base = makeTempDir(t, "pp-5-inflight-");
    const dataDir = join(base, "data");
    const repo = initRepo(join(base, "repo"));
    const app = await openTestApp(t, dataDir, repo, 15);

    const lead = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Lead" },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    await say(app, lead.id, "ready");

    // 1. Rapid off -> on toggle while check is held under repo lock -> must reject prior handoff.
    const toggleWorker = await startFinishedWorker(app, lead.id, "InFlightToggle", "ift-1", true);
    const toggleTree = app.sessionMeta(toggleWorker.session)!.worktree!;
    let releaseToggleGate!: () => void;
    let toggleEntered = false;

    app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest(async (sessionId) => {
        if (sessionId === Number(toggleWorker.session)) {
            toggleEntered = true;
            await new Promise<void>((resolve) => {
                releaseToggleGate = resolve;
            });
        }
    });

    await app.linkedSessions.archive(
        lead.id,
        { to: toggleWorker.address, archived: true },
        "arch-ift1",
    );
    await until(() => toggleEntered, "toggle worker entered lock");
    await app.setWorktreeCleanupOnComplete(owner(app), false);
    await app.setWorktreeCleanupOnComplete(owner(app), true);
    releaseToggleGate();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(existsSync(toggleTree.path), true);
    assert.equal(app.sessionMeta(toggleWorker.session)?.worktreeReleased, undefined);

    // 2. `team send` completes while check is held under repo lock -> worker idle again, still must NOT release!
    const sendWorker = await startFinishedWorker(app, lead.id, "InFlightSend", "ifs-1", true);
    const sendTree = app.sessionMeta(sendWorker.session)!.worktree!;
    let releaseSendGate!: () => void;
    let sendEntered = false;

    app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest(async (sessionId) => {
        if (sessionId === Number(sendWorker.session)) {
            sendEntered = true;
            await new Promise<void>((resolve) => {
                releaseSendGate = resolve;
            });
        }
    });

    await app.linkedSessions.archive(
        lead.id,
        { to: sendWorker.address, archived: true },
        "arch-ifs1",
    );
    await until(() => sendEntered, "send worker entered lock");
    await app.linkedSessions.send(
        lead.id,
        { to: sendWorker.address, message: "follow up during check" },
        "ifs-send-1",
    );
    await until(
        () =>
            !app.isBusy(sendWorker.session) &&
            !app.linkedSessions.hasPendingReport(sendWorker.session),
        "in-flight send worker finished and went idle again",
    );
    releaseSendGate();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(existsSync(sendTree.path), true);
    assert.equal(app.sessionMeta(sendWorker.session)?.worktreeReleased, undefined);

    // 3. Post-isolation cancellation (unarchive AFTER `git worktree move` to `.releasing-...`) -> restores exact folder & Git reg!
    app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest(undefined);
    const postIsoWorker = await startFinishedWorker(app, lead.id, "PostIsoCancel", "pic-1", true);
    const postIsoTree = app.sessionMeta(postIsoWorker.session)!.worktree!;
    const origIno = lstatSync(postIsoTree.path).ino;
    let observedIsolatedPath = "";

    app.sessionCleanup.autoWorktreeCleanup.setAfterIsolateHookForTest(
        async (sessionId, isolatedPath) => {
            if (sessionId === Number(postIsoWorker.session)) {
                observedIsolatedPath = isolatedPath;
                assert.equal(existsSync(isolatedPath), true);
                assert.equal(existsSync(postIsoTree.path), false);
                await app.commands.updateSession(postIsoWorker.session, owner(app), {
                    archived: false,
                });
            }
        },
    );

    await app.linkedSessions.archive(
        lead.id,
        { to: postIsoWorker.address, archived: true },
        "arch-pic1",
    );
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
    const base = makeTempDir(t, "pp-5-race-");
    const dataDir = join(base, "data");
    const repo = initRepo(join(base, "repo"));
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const binDir = join(base, "bin");
    const stateDir = join(base, "race-state");

    mkdirSync(binDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });

    const app = await openTestApp(t, dataDir, repo, 20);
    const lead = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Lead" },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    await say(app, lead.id, "ready");

    const wIgnored = await startFinishedWorker(app, lead.id, "RaceIgnored", "ri-1", true);
    const wDetBefore = await startFinishedWorker(app, lead.id, "RaceDetBefore", "rdb-1", true);
    const wDetAfter = await startFinishedWorker(app, lead.id, "RaceDetAfter", "rda-1", true);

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
OUT="$("$REAL_GIT" "$@")"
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

printf '%s' "$OUT"
if [ -n "$OUT" ]; then printf '\\n'; fi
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
        await app.linkedSessions.archive(
            lead.id,
            { to: wIgnored.address, archived: true },
            "arch-ri",
        );
        await app.linkedSessions.archive(
            lead.id,
            { to: wDetBefore.address, archived: true },
            "arch-rdb",
        );
        await app.linkedSessions.archive(
            lead.id,
            { to: wDetAfter.address, archived: true },
            "arch-rda",
        );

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

    // 1. Late ignored file survived at exact path, inode, file content, and Git registration.
    assert.equal(existsSync(tIgnored.path), true);
    assert.equal(lstatSync(tIgnored.path).ino, inoIgnored);
    assert.equal(
        readFileSync(join(tIgnored.path, "proof.ignored"), "utf8"),
        "late-ignored-proof\n",
    );
    assert.equal(app.sessionMeta(wIgnored.session)?.worktreeReleased, undefined);
    assert.equal(app.sessionMeta(wIgnored.session)?.worktree?.path, tIgnored.path);
    assert.ok(list.includes(`worktree ${tIgnored.path}`));

    // 2. Detached commit before 2nd status survived at exact path, inode, SHA, and Git registration.
    const dbSha = readFileSync(join(stateDir, "db.sha"), "utf8").trim();

    assert.equal(existsSync(tDetBefore.path), true);
    assert.equal(lstatSync(tDetBefore.path).ino, inoDetBefore);
    assert.equal(gitIn(tDetBefore.path, "rev-parse", "HEAD"), dbSha);
    assert.equal(app.sessionMeta(wDetBefore.session)?.worktreeReleased, undefined);
    assert.ok(list.includes(`worktree ${tDetBefore.path}`));

    // 3. Detached commit AFTER 2nd status survived reversible isolation + restore with exact SHA and Git registration.
    const daSha = readFileSync(join(stateDir, "da.sha"), "utf8").trim();

    assert.equal(existsSync(tDetAfter.path), true);
    assert.equal(lstatSync(tDetAfter.path).ino, inoDetAfter);
    assert.equal(gitIn(tDetAfter.path, "rev-parse", "HEAD"), daSha);
    assert.equal(app.sessionMeta(wDetAfter.session)?.worktreeReleased, undefined);
    assert.ok(list.includes(`worktree ${tDetAfter.path}`));
});

test("crash recovery handles interrupted isolation, reoccupied original path, offline or tampered external root, and verified post-remove finalization", async (t) => {
    const base = makeTempDir(t, "pp-5-recov-");
    const dataDir = join(base, "data");
    const repo = initRepo(join(base, "repo"));
    const overrideParent = join(base, "ext-drive");

    mkdirSync(overrideParent, { recursive: true });
    const app = await openTestApp(t, dataDir, repo, 500, { worktreesDir: overrideParent });
    const lead = await app.commands.createSession(
        owner(app),
        { cwd: repo, title: "Lead" },
        { model: { provider: "faux", modelId: "faux-1" } },
    );

    await say(app, lead.id, "ready");

    // 1. Interrupted while isolated with an ignored file -> restored cleanly with exact inode & Git registration.
    const wRestore = await startFinishedWorker(app, lead.id, "RecovRestore", "rr-1", true);
    const tRestore = app.sessionMeta(wRestore.session)!.worktree!;
    const restoreIno = lstatSync(tRestore.path).ino;
    const restoreProof = app.managedStorage.captureWorktree(tRestore.path);
    const restoreIso = join(dirname(tRestore.path), `.releasing-${basename(tRestore.path)}-111111`);

    assert.equal(restoreProof.state, "verified");
    writeFileSync(join(tRestore.path, "survive.ignored"), "keep-through-crash\n");
    gitIn(repo, "worktree", "move", tRestore.path, restoreIso);

    // 2. Original path reoccupied while isolated -> NEVER overwrites occupant, preserves both fail-closed.
    const wReocc = await startFinishedWorker(app, lead.id, "RecovReocc", "ro-1", true);
    const tReocc = app.sessionMeta(wReocc.session)!.worktree!;
    const reoccProof = app.managedStorage.captureWorktree(tReocc.path);
    const reoccIso = join(dirname(tReocc.path), `.releasing-${basename(tReocc.path)}-222222`);

    assert.equal(reoccProof.state, "verified");
    gitIn(repo, "worktree", "move", tReocc.path, reoccIso);
    mkdirSync(tReocc.path, { mode: 0o700 });
    writeFileSync(join(tReocc.path, "occupant.txt"), "do-not-overwrite\n");

    // 3. Interrupted after `git worktree remove` on verified root -> finalizes released without falling back to source.
    const wGone = await startFinishedWorker(app, lead.id, "RecovGone", "rg-1", true);
    const tGone = app.sessionMeta(wGone.session)!.worktree!;
    const goneProof = app.managedStorage.captureWorktree(tGone.path);
    const goneIso = join(dirname(tGone.path), `.releasing-${basename(tGone.path)}-333333`);

    assert.equal(goneProof.state, "verified");
    gitIn(repo, "worktree", "move", tGone.path, goneIso);
    gitIn(repo, "worktree", "remove", goneIso);

    // 4. External root goes offline / marker tampered -> NEVER treats absence as released!
    const wOffline = await startFinishedWorker(app, lead.id, "RecovOffline", "rof-1", true);
    const tOffline = app.sessionMeta(wOffline.session)!.worktree!;
    const offlineProof = app.managedStorage.captureWorktree(tOffline.path);
    const offlineIso = join(dirname(tOffline.path), `.releasing-${basename(tOffline.path)}-444444`);
    const extRoot = dirname(tOffline.path);

    assert.equal(offlineProof.state, "verified");
    assert.equal(offlineProof.version, 2);

    await app.harness.commit(async (tx) => {
        const items = (await tx.doc(SessionsDoc)).items;

        items[String(wRestore.session)]!.archived = true;
        items[String(wRestore.session)]!.worktreeReleased = {
            branch: tRestore.branch,
            source: tRestore.source,
            at: app.now(),
            state: "releasing",
            isolatedPath: restoreIso,
            proof: restoreProof,
            handoffToken: "tok-restore",
        };
        items[String(wReocc.session)]!.archived = true;
        items[String(wReocc.session)]!.worktreeReleased = {
            branch: tReocc.branch,
            source: tReocc.source,
            at: app.now(),
            state: "releasing",
            isolatedPath: reoccIso,
            proof: reoccProof,
            handoffToken: "tok-reocc",
        };
        items[String(wGone.session)]!.archived = true;
        items[String(wGone.session)]!.worktreeReleased = {
            branch: tGone.branch,
            source: tGone.source,
            at: app.now(),
            state: "releasing",
            isolatedPath: goneIso,
            proof: goneProof,
            handoffToken: "tok-gone",
        };
        items[String(wOffline.session)]!.archived = true;
        items[String(wOffline.session)]!.worktreeReleased = {
            branch: tOffline.branch,
            source: tOffline.source,
            at: app.now(),
            state: "releasing",
            isolatedPath: offlineIso,
            proof: offlineProof,
            handoffToken: "tok-offline",
        };
    }, context);
    await app.close();

    // First reopen with the external root OFFLINE (parked aside): NOTHING on it may be finalized as `released`!
    const parkedRoot = `${extRoot}.offline`;

    renameSync(extRoot, parkedRoot);
    const offlineApp = await openTestApp(t, dataDir, repo, 500, { worktreesDir: overrideParent });

    assert.equal(offlineApp.sessionMeta(wGone.session)?.worktreeReleased?.state, "releasing");
    assert.notEqual(offlineApp.sessionMeta(wGone.session)?.worktree, undefined);
    assert.equal(offlineApp.sessionMeta(wOffline.session)?.worktreeReleased?.state, "releasing");
    assert.notEqual(offlineApp.sessionMeta(wOffline.session)?.worktree, undefined);
    await offlineApp.close();

    // Bring root back, tamper its marker -> STILL refuses to finalize or move anything!
    renameSync(parkedRoot, extRoot);
    const markerPath = join(extRoot, WORKTREE_ROOT_MARKER);
    const originalMarker = readFileSync(markerPath, "utf8");

    writeFileSync(markerPath, JSON.stringify({ version: 1, token: "tampered" }));
    const tamperedApp = await openTestApp(t, dataDir, repo, 500, { worktreesDir: overrideParent });

    assert.equal(tamperedApp.sessionMeta(wGone.session)?.worktreeReleased?.state, "releasing");
    assert.equal(tamperedApp.sessionMeta(wRestore.session)?.worktreeReleased?.state, "releasing");
    assert.equal(existsSync(restoreIso), true);
    await tamperedApp.close();

    // Restore exact valid marker -> now recovery runs cleanly against the verified root!
    writeFileSync(markerPath, originalMarker);
    const recovered = await openTestApp(t, dataDir, repo, 500, { worktreesDir: overrideParent });

    // 1. Restored worktree is back at original path with exact inode, ignored file, and Git registration.
    assert.equal(existsSync(tRestore.path), true);
    assert.equal(existsSync(restoreIso), false);
    assert.equal(lstatSync(tRestore.path).ino, restoreIno);
    assert.equal(
        readFileSync(join(tRestore.path, "survive.ignored"), "utf8"),
        "keep-through-crash\n",
    );
    assert.equal(recovered.sessionMeta(wRestore.session)?.worktreeReleased, undefined);
    assert.equal(
        gitIn(tRestore.path, "symbolic-ref", "-q", "HEAD"),
        `refs/heads/${tRestore.branch}`,
    );

    // 2. Reoccupied original path was NOT overwritten; isolated folder preserved; session stays fail-closed.
    assert.equal(readFileSync(join(tReocc.path, "occupant.txt"), "utf8"), "do-not-overwrite\n");
    assert.equal(existsSync(reoccIso), true);
    assert.equal(recovered.sessionMeta(wReocc.session)?.worktreeReleased?.state, "releasing");

    // 3. Verified post-remove finalized as `released` without falling back to `worktree.source`.
    assert.equal(recovered.sessionMeta(wGone.session)?.worktree, undefined);
    assert.equal(recovered.sessionMeta(wGone.session)?.worktreeReleased?.state, "released");
    assert.notEqual(recovered.cwdOf(wGone.session), tGone.source);

    // 4. Intact un-moved worktree cleared `releasing` and stayed intact.
    assert.equal(existsSync(tOffline.path), true);
    assert.equal(recovered.sessionMeta(wOffline.session)?.worktreeReleased, undefined);
});
