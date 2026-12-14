import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseArgs as parseLauncherArgs } from "../src/launcher/options.ts";
import { git as runGit } from "../src/server/git.ts";
import {
    externalWorktreeRootName,
    previewWorktreePlacement,
    WORKTREE_ROOT_MARKER,
    WORKTREES_DISABLED_MESSAGE,
} from "../src/server/worktree-storage.ts";
import { setWorktreeGitForTest } from "../src/server/worktrees.ts";
import {
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import {
    apiGet,
    apiPost,
    createGate,
    expectHttpStatus,
    gitIn,
    initWorktreeRepo,
    makeTempDir,
    openWorktreeApp,
    startPrivateHttp,
} from "./worktree-helpers.ts";

test("launcher parses --worktrees / PI_POCKET_WORKTREES_DIR, refuses missing override without fallback, and places worktrees in an existing override", async (t) => {
    const prev = process.env.PI_POCKET_WORKTREES_DIR;
    const base = makeTempDir(t, "pp-wt-opt-");
    const envDir = join(base, "from-env");
    const cliDir = join(base, "from-cli");

    t.after(() => {
        if (prev === undefined) {
            delete process.env.PI_POCKET_WORKTREES_DIR;
        } else {
            process.env.PI_POCKET_WORKTREES_DIR = prev;
        }
    });

    process.env.PI_POCKET_WORKTREES_DIR = envDir;
    assert.equal(parseLauncherArgs([]).worktreesDir, envDir);
    assert.equal(parseLauncherArgs(["--worktrees", cliDir]).worktreesDir, cliDir);

    const dataDir = join(base, "data");
    const repo = initWorktreeRepo(join(base, "repo"));
    const app = await openWorktreeApp(t, {
        dataDir,
        defaultCwd: repo,
        worktreesDir: cliDir,
        provider: scriptedModel().provider,
    });

    assert.equal(app.worktreesDir, cliDir);
    // Ordinary non-worktree session still succeeds.
    const plain = await app.commands.createSession(owner(app), { cwd: repo, title: "Plain" });

    assert.equal(app.sessionMeta(plain.id)?.worktree, undefined);
    // Missing override directory refuses rather than silently creating in `<dataDir>/worktrees`.
    await assert.rejects(
        app.commands.createSession(owner(app), { cwd: repo, title: "Blocked", worktree: true }),
        expectHttpStatus(409),
    );
    assert.deepEqual(readdirSync(join(dataDir, "worktrees")), []);
    assert.equal(gitIn(repo, "branch", "--list", "pocket/*"), "");

    // Once the override directory exists, creation places the worktree inside the profile-isolated override root.
    mkdirSync(cliDir, { recursive: true, mode: 0o700 });
    const placed = await app.commands.createSession(owner(app), {
        cwd: repo,
        title: "Override WT",
        worktree: true,
    });
    const worktree = app.sessionMeta(placed.id)?.worktree;

    assert.ok(worktree !== undefined);
    assert.equal(
        worktree.path.startsWith(join(cliDir, externalWorktreeRootName(app.canonicalDataDir))),
        true,
    );
    assert.equal(existsSync(worktree.path), true);
    assert.deepEqual(readdirSync(join(dataDir, "worktrees")), []);
});

test("Allow new worktrees enforces owner-only mutation, persists across reopen, broadcasts hello, blocks all creation paths without side effects, and re-enables opt-in", async (t) => {
    const base = makeTempDir(t, "pp-wt-pol-");
    const dataDir = join(base, "data");
    const repo = initWorktreeRepo(join(base, "repo"));
    const app = await openApp(scriptedModel(), dataDir);

    t.after(async () => {
        setWorktreeGitForTest(undefined);
        await app.close();
    });

    const guestAdded = app.config.addUser("Guest", "guest");
    const { base: url } = await startPrivateHttp(t, app);
    const ownerTab = fakeTab(undefined, owner(app));
    const guestTab = fakeTab(undefined, guestAdded.user);

    await app.attach(ownerTab.client);
    await app.attach(guestTab.client);

    const tabEnabled = (tab: ReturnType<typeof fakeTab>) =>
        (tab.last("hello") as { server?: { worktreesEnabled?: boolean } })?.server
            ?.worktreesEnabled;

    // Default allowed.
    assert.equal(app.config.worktreesEnabled, true);
    assert.equal(tabEnabled(ownerTab), true);

    // Non-owner cannot mutate; non-boolean rejected.
    assert.equal(
        (await apiPost(url, "/api/settings", guestAdded.token, { worktreesEnabled: false })).status,
        403,
    );
    assert.equal(app.config.worktreesEnabled, true);
    assert.equal(
        (await apiPost(url, "/api/settings", app.config.ownerToken, { worktreesEnabled: "off" }))
            .status,
        400,
    );

    // Create an existing worktree session + a normal session with one turn (for fork/resend/linked tests).
    const existingWt = await app.commands.createSession(owner(app), {
        cwd: repo,
        title: "Existing WT",
        worktree: true,
    });
    const existingWtPath = app.sessionMeta(existingWt.id)!.worktree!.path;

    assert.ok(existsSync(existingWtPath));
    const sourceSessionId = await newSession(app, repo);

    await say(app, sourceSessionId, "hello");
    const conv = await app.conversation(sourceSessionId);
    const userEntry = (await conv.entries({}, 20, undefined, context)).items.find(
        (each) => each.kind === "pi.user",
    );

    assert.ok(userEntry);

    // Owner disables without restart -> broadcasts fresh hello to owner and guest tabs.
    assert.equal(
        (await apiPost(url, "/api/settings", app.config.ownerToken, { worktreesEnabled: false }))
            .status,
        200,
    );
    assert.equal(app.config.worktreesEnabled, false);
    assert.equal(tabEnabled(ownerTab), false);
    assert.equal(tabEnabled(guestTab), false);

    // Preview returns actionable `disabled` with no placement, no path, no disk info, and no git inspection.
    const disabledPreview = await previewWorktreePlacement({
        cwd: join(base, "does-not-exist"),
        dataDir,
        worktreesEnabled: false,
    });

    assert.equal(disabledPreview.ok, false);
    assert.equal(disabledPreview.status, "disabled");
    assert.equal(disabledPreview.code, "worktrees-disabled");
    assert.equal(disabledPreview.placement, undefined);
    assert.equal(disabledPreview.space, undefined);

    const wtEntriesBefore = readdirSync(join(dataDir, "worktrees"));
    const branchesBefore = gitIn(repo, "branch", "--list", "pocket/*");

    // Stale client requests across new session, fork, resend, and linked session all refuse with 403 and no side effects.
    const sessionRes = await apiPost(url, "/api/sessions", guestAdded.token, {
        cwd: repo,
        title: "Stale New",
        worktree: true,
    });

    assert.equal(sessionRes.status, 403);
    assert.match(await sessionRes.text(), new RegExp(WORKTREES_DISABLED_MESSAGE));

    assert.equal(
        (
            await apiPost(url, `/api/c/${String(sourceSessionId)}/fork`, app.config.ownerToken, {
                worktree: true,
            })
        ).status,
        403,
    );
    assert.equal(
        (
            await apiPost(url, `/api/c/${String(sourceSessionId)}/resend`, app.config.ownerToken, {
                entryId: userEntry.id,
                worktree: true,
            })
        ).status,
        403,
    );
    await assert.rejects(
        app.linkedSessions.start(
            sourceSessionId,
            { title: "Linked WT", message: "do work", worktree: true },
            "linked-disabled-1",
        ),
        expectHttpStatus(403),
    );

    assert.deepEqual(readdirSync(join(dataDir, "worktrees")), wtEntriesBefore);
    assert.equal(gitIn(repo, "branch", "--list", "pocket/*"), branchesBefore);
    assert.equal(
        existsSync(join(dataDir, "worktree-pending"))
            ? readdirSync(join(dataDir, "worktree-pending")).length
            : 0,
        0,
    );

    // Ordinary sessions and existing worktree removal still work while disabled.
    assert.equal(
        (await apiPost(url, "/api/sessions", guestAdded.token, { cwd: repo, title: "Ordinary" }))
            .status,
        200,
    );
    await app.commands.removeWorktree(existingWt.id, owner(app), false);
    assert.equal(existsSync(existingWtPath), false);

    // Close and reopen: disabled state persists across restarts.
    await app.close();
    const reopened = await openApp(scriptedModel(), dataDir);

    t.after(() => reopened.close());
    assert.equal(reopened.config.worktreesEnabled, false);
    await assert.rejects(
        reopened.commands.createSession(owner(reopened), { cwd: repo, worktree: true }),
        expectHttpStatus(403),
    );

    // Re-enable without restart: ordinary remains opt-in, worktree: true succeeds again.
    await reopened.setWorktreesEnabled(owner(reopened), true);
    const optInCheck = await reopened.commands.createSession(owner(reopened), {
        cwd: repo,
        title: "Still Plain",
    });

    assert.equal(reopened.sessionMeta(optInCheck.id)?.worktree, undefined);
    const reenabledWt = await reopened.commands.createSession(owner(reopened), {
        cwd: repo,
        title: "Reenabled WT",
        worktree: true,
    });

    assert.ok(reopened.sessionMeta(reenabledWt.id)?.worktree !== undefined);

    // Queued waiter recheck: pause A inside `git worktree add`, queue B on repo lock, disable while B waits -> B refuses with 403.
    let addCalls = 0;
    const addGate = createGate();

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "add") {
            addCalls++;

            if (addCalls === 1) {
                await addGate.hold();
            }
        }

        return runGit(cwd, args, options);
    });

    const firstStart = reopened.commands.createSession(owner(reopened), {
        cwd: repo,
        title: "Queued A",
        worktree: true,
    });

    await addGate.entered;
    const secondStart = reopened.commands.createSession(owner(reopened), {
        cwd: repo,
        title: "Queued B",
        worktree: true,
    });

    // Give B time to finish snapshotSource and enter the per-repo lock queue.
    await new Promise((resolve) => setTimeout(resolve, 150));
    await reopened.setWorktreesEnabled(owner(reopened), false);
    addGate.release();

    const firstDone = await firstStart;

    assert.ok(reopened.sessionMeta(firstDone.id)?.worktree !== undefined);
    await assert.rejects(secondStart, expectHttpStatus(403));
    assert.equal(addCalls, 1);
    await until(
        () =>
            !existsSync(join(dataDir, "worktree-pending")) ||
            readdirSync(join(dataDir, "worktree-pending")).length === 0,
        "pending cleared",
    );
});

test("non-owner GET/POST /api/fs hides and denies private managed worktree roots (including hidden=1 and symlinks) without hiding project folders", async (t) => {
    const base = makeTempDir(t, "pp-wt-priv-");
    const dataDir = join(base, "data");
    const workspaceParent = join(base, "projects");
    const otherProfileRoot = join(workspaceParent, ".pi-pocket-worktrees-deadbeefcafebabe");

    mkdirSync(join(workspaceParent, "my-app"), { recursive: true });
    mkdirSync(join(workspaceParent, ".github"), { recursive: true });
    mkdirSync(otherProfileRoot, { recursive: true, mode: 0o700 });
    writeFileSync(join(otherProfileRoot, WORKTREE_ROOT_MARKER), '{"version":1}\n');

    const app = await openApp(scriptedModel(), dataDir);

    t.after(() => app.close());

    const ownExtRoot = join(workspaceParent, externalWorktreeRootName(app.canonicalDataDir));

    app.managedStorage.ensureExternalWorktreeRoot({
        rootPath: ownExtRoot,
        kind: "project-volume",
        allowCreate: true,
    });
    const symlinkBypass = join(workspaceParent, "innocent-link");

    symlinkSync(ownExtRoot, symlinkBypass);

    const guestAdded = app.config.addUser("Guest", "guest");
    const { base: url } = await startPrivateHttp(t, app);

    const listDirs = async (token: string) => {
        const res = await apiGet(
            url,
            `/api/fs?path=${encodeURIComponent(workspaceParent)}&hidden=1`,
            token,
        );

        assert.equal(res.status, 200);

        return ((await res.json()) as { dirs: { name: string }[] }).dirs.map((each) => each.name);
    };

    // Non-owner listing with hidden=1 keeps normal & ordinary hidden folders, omits managed roots and symlink bypass.
    const guestDirs = await listDirs(guestAdded.token);

    assert.ok(guestDirs.includes("my-app"));
    assert.ok(guestDirs.includes(".github"));
    assert.ok(!guestDirs.includes(externalWorktreeRootName(app.canonicalDataDir)));
    assert.ok(!guestDirs.includes(".pi-pocket-worktrees-deadbeefcafebabe"));
    assert.ok(!guestDirs.includes("innocent-link"));

    // Non-owner direct listing & folder creation inside managed roots (or via symlink) are denied with 403.
    for (const deniedPath of [ownExtRoot, symlinkBypass, join(app.canonicalDataDir, "worktrees")]) {
        const res = await apiGet(
            url,
            `/api/fs?path=${encodeURIComponent(deniedPath)}&hidden=1`,
            guestAdded.token,
        );

        assert.equal(res.status, 403, `expected 403 for GET /api/fs on ${deniedPath}`);
    }

    assert.equal(
        (
            await apiPost(url, "/api/fs", guestAdded.token, {
                path: join(symlinkBypass, "sneaky"),
            })
        ).status,
        403,
    );
    assert.equal(existsSync(join(ownExtRoot, "sneaky")), false);

    // Owner still sees everything with hidden=1.
    assert.ok(
        (await listDirs(app.config.ownerToken)).includes(
            externalWorktreeRootName(app.canonicalDataDir),
        ),
    );
});
