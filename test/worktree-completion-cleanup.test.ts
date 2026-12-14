import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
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
    writeFileSync(join(dir, ".gitignore"), "dist/\n.env\n");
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
): Promise<PocketApp> {
    const faux = scriptedModel();
    const app = await PocketApp.open({
        dataDir,
        defaultCwd,
        supervised: false,
        browser: null,
        worktreeCompletionGraceMs: graceMs,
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
