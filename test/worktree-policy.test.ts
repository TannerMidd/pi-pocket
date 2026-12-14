import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseArgs as parseLauncherArgs } from "../src/launcher/options.ts";
import { PocketApp } from "../src/server/app.ts";
import { git as runGit } from "../src/server/git.ts";
import { createHandler } from "../src/server/http.ts";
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
    writeFileSync(join(dir, "app.ts"), "export const v = 1;\n");
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-qm", "init");

    return realpathSync.native(dir);
}

async function startHttp(t: TestContext, app: PocketApp): Promise<{ base: string }> {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();

    assert.ok(address && typeof address === "object");

    return { base: `http://127.0.0.1:${address.port}` };
}

function authHeaders(token: string, post = false): Record<string, string> {
    return {
        authorization: `Bearer ${token}`,
        ...(post ? { "x-pocket": "1", "content-type": "application/json" } : {}),
    };
}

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
    const repo = initRepo(join(base, "repo"));
    const faux = scriptedModel();
    const app = await PocketApp.open({
        dataDir,
        defaultCwd: repo,
        worktreesDir: cliDir,
        supervised: false,
        browser: null,
        configureModels: (models) => models.registerNativeProvider(faux.provider),
        log: () => {},
    });

    t.after(() => app.close());

    assert.equal(app.worktreesDir, cliDir);
    // Ordinary non-worktree session still succeeds.
    const plain = await app.commands.createSession(owner(app), { cwd: repo, title: "Plain" });

    assert.equal(app.sessionMeta(plain.id)?.worktree, undefined);
    // Missing override directory refuses rather than silently creating in `<dataDir>/worktrees`.
    await assert.rejects(
        app.commands.createSession(owner(app), { cwd: repo, title: "Blocked", worktree: true }),
        (error: unknown) => (error as { status?: number }).status === 409,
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
    const repo = initRepo(join(base, "repo"));
    const app = await openApp(scriptedModel(), dataDir);

    t.after(async () => {
        setWorktreeGitForTest(undefined);
        await app.close();
    });

    const guestAdded = app.config.addUser("Guest", "guest");
    const { base: url } = await startHttp(t, app);
    const ownerTab = fakeTab(undefined, owner(app));
    const guestTab = fakeTab(undefined, guestAdded.user);

    await app.attach(ownerTab.client);
    await app.attach(guestTab.client);

    // Default allowed.
    assert.equal(app.config.worktreesEnabled, true);
    assert.equal(
        (ownerTab.last("hello") as { server?: { worktreesEnabled?: boolean } })?.server
            ?.worktreesEnabled,
        true,
    );

    // Non-owner cannot mutate; non-boolean rejected.
    const guestDeny = await fetch(`${url}/api/settings`, {
        method: "POST",
        headers: authHeaders(guestAdded.token, true),
        body: JSON.stringify({ worktreesEnabled: false }),
    });

    assert.equal(guestDeny.status, 403);
    assert.equal(app.config.worktreesEnabled, true);

    const badType = await fetch(`${url}/api/settings`, {
        method: "POST",
        headers: authHeaders(app.config.ownerToken, true),
        body: JSON.stringify({ worktreesEnabled: "off" }),
    });

    assert.equal(badType.status, 400);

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
    const entries = await conv.entries({}, 20, undefined, context);
    const userEntry = entries.items.find((each) => each.kind === "pi.user");

    assert.ok(userEntry);

    // Owner disables without restart -> broadcasts fresh hello to owner and guest tabs.
    const disableRes = await fetch(`${url}/api/settings`, {
        method: "POST",
        headers: authHeaders(app.config.ownerToken, true),
        body: JSON.stringify({ worktreesEnabled: false }),
    });

    assert.equal(disableRes.status, 200);
    assert.equal(app.config.worktreesEnabled, false);
    assert.equal(
        (ownerTab.last("hello") as { server?: { worktreesEnabled?: boolean } })?.server
            ?.worktreesEnabled,
        false,
    );
    assert.equal(
        (guestTab.last("hello") as { server?: { worktreesEnabled?: boolean } })?.server
            ?.worktreesEnabled,
        false,
    );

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
    const sessionRes = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: authHeaders(guestAdded.token, true),
        body: JSON.stringify({ cwd: repo, title: "Stale New", worktree: true }),
    });

    assert.equal(sessionRes.status, 403);
    assert.match(await sessionRes.text(), new RegExp(WORKTREES_DISABLED_MESSAGE));

    const forkRes = await fetch(`${url}/api/c/${String(sourceSessionId)}/fork`, {
        method: "POST",
        headers: authHeaders(app.config.ownerToken, true),
        body: JSON.stringify({ worktree: true }),
    });

    assert.equal(forkRes.status, 403);

    const resendRes = await fetch(`${url}/api/c/${String(sourceSessionId)}/resend`, {
        method: "POST",
        headers: authHeaders(app.config.ownerToken, true),
        body: JSON.stringify({ entryId: userEntry.id, worktree: true }),
    });

    assert.equal(resendRes.status, 403);

    await assert.rejects(
        app.linkedSessions.start(
            sourceSessionId,
            { title: "Linked WT", message: "do work", worktree: true },
            "linked-disabled-1",
        ),
        (error: unknown) => (error as { status?: number }).status === 403,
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
    const ordinaryRes = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: authHeaders(guestAdded.token, true),
        body: JSON.stringify({ cwd: repo, title: "Ordinary" }),
    });

    assert.equal(ordinaryRes.status, 200);
    await app.commands.removeWorktree(existingWt.id, owner(app), false);
    assert.equal(existsSync(existingWtPath), false);

    // Close and reopen: disabled state persists across restarts.
    await app.close();
    const reopened = await openApp(scriptedModel(), dataDir);

    t.after(() => reopened.close());
    assert.equal(reopened.config.worktreesEnabled, false);
    await assert.rejects(
        reopened.commands.createSession(owner(reopened), { cwd: repo, worktree: true }),
        (error: unknown) => (error as { status?: number }).status === 403,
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
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstWaiting = new Promise<void>((resolve) => {
        firstEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
    });

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "add") {
            addCalls++;

            if (addCalls === 1) {
                firstEntered();
                await gate;
            }
        }

        return runGit(cwd, args, options);
    });

    const firstStart = reopened.commands.createSession(owner(reopened), {
        cwd: repo,
        title: "Queued A",
        worktree: true,
    });

    await firstWaiting;
    const secondStart = reopened.commands.createSession(owner(reopened), {
        cwd: repo,
        title: "Queued B",
        worktree: true,
    });

    // Give B time to finish snapshotSource and enter the per-repo lock queue.
    await new Promise((resolve) => setTimeout(resolve, 150));
    await reopened.setWorktreesEnabled(owner(reopened), false);
    releaseFirst();

    const firstDone = await firstStart;

    assert.ok(reopened.sessionMeta(firstDone.id)?.worktree !== undefined);
    await assert.rejects(
        secondStart,
        (error: unknown) => (error as { status?: number }).status === 403,
    );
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
    const normalProject = join(workspaceParent, "my-app");
    const hiddenDir = join(workspaceParent, ".github");
    const otherProfileRoot = join(workspaceParent, ".pi-pocket-worktrees-deadbeefcafebabe");

    mkdirSync(normalProject, { recursive: true });
    mkdirSync(hiddenDir, { recursive: true });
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
    const { base: url } = await startHttp(t, app);

    // Non-owner listing with hidden=1 keeps normal & ordinary hidden folders, omits managed roots and symlink bypass.
    const guestList = await fetch(
        `${url}/api/fs?path=${encodeURIComponent(workspaceParent)}&hidden=1`,
        { headers: authHeaders(guestAdded.token) },
    );

    assert.equal(guestList.status, 200);
    const guestDirs = ((await guestList.json()) as { dirs: { name: string }[] }).dirs.map(
        (each) => each.name,
    );

    assert.ok(guestDirs.includes("my-app"));
    assert.ok(guestDirs.includes(".github"));
    assert.ok(!guestDirs.includes(externalWorktreeRootName(app.canonicalDataDir)));
    assert.ok(!guestDirs.includes(".pi-pocket-worktrees-deadbeefcafebabe"));
    assert.ok(!guestDirs.includes("innocent-link"));

    // Non-owner direct listing & folder creation inside managed roots (or via symlink) are denied with 403.
    for (const deniedPath of [ownExtRoot, symlinkBypass, join(app.canonicalDataDir, "worktrees")]) {
        const res = await fetch(`${url}/api/fs?path=${encodeURIComponent(deniedPath)}&hidden=1`, {
            headers: authHeaders(guestAdded.token),
        });

        assert.equal(res.status, 403, `expected 403 for GET /api/fs on ${deniedPath}`);
    }

    const postDenied = await fetch(`${url}/api/fs`, {
        method: "POST",
        headers: authHeaders(guestAdded.token, true),
        body: JSON.stringify({ path: join(symlinkBypass, "sneaky") }),
    });

    assert.equal(postDenied.status, 403);
    assert.equal(existsSync(join(ownExtRoot, "sneaky")), false);

    // Owner still sees everything with hidden=1.
    const ownerList = await fetch(
        `${url}/api/fs?path=${encodeURIComponent(workspaceParent)}&hidden=1`,
        { headers: authHeaders(app.config.ownerToken) },
    );

    assert.equal(ownerList.status, 200);
    const ownerDirs = ((await ownerList.json()) as { dirs: { name: string }[] }).dirs.map(
        (each) => each.name,
    );

    assert.ok(ownerDirs.includes(externalWorktreeRootName(app.canonicalDataDir)));
});
