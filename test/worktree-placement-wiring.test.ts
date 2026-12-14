import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    lstatSync,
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
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { git as runGit, GitError } from "../src/server/git.ts";
import { createHandler } from "../src/server/http.ts";
import {
    externalWorktreeRootName,
    MIN_HEADROOM_BYTES,
    WORKTREE_ROOT_MARKER,
    WORKTREE_ROOT_REGISTRY,
    WORKTREES_DISABLED_MESSAGE,
    type WorktreePreviewView,
} from "../src/server/worktree-storage.ts";
import { setWorktreeGitForTest } from "../src/server/worktrees.ts";
import { context, owner, say, scriptedModel } from "./helpers.ts";

const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function makeTempDirIn(t: TestContext, parent: string, prefix: string): string {
    const dir = realpathSync.native(mkdtempSync(join(parent, prefix)));

    t.after(() => rmSync(dir, { recursive: true, force: true }));

    return dir;
}

function initRepo(dir: string, extraFiles: Record<string, string | Buffer> = {}): string {
    mkdirSync(join(dir, "packages", "app"), { recursive: true });
    gitIn(dir, "init", "-q");
    gitIn(dir, "config", "core.autocrlf", "false");
    gitIn(dir, "config", "user.email", "test@example.com");
    gitIn(dir, "config", "user.name", "Tester");
    writeFileSync(join(dir, "packages", "app", "index.ts"), "export const v = 1;\n");

    for (const [rel, content] of Object.entries(extraFiles)) {
        const target = join(dir, rel);

        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
    }

    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-qm", "init");

    return realpathSync.native(dir);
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

function authHeaders(token: string, post = false): Record<string, string> {
    return {
        authorization: `Bearer ${token}`,
        ...(post ? { "x-pocket": "1", "content-type": "application/json" } : {}),
    };
}

function assertNoInternalLeaks(rawJson: string, forbidden: readonly string[]): void {
    assert.ok(!rawJson.includes('"volumeKey"'), "must not expose internal volumeKey");
    assert.ok(!rawJson.includes('"dev:'), "must not expose device ids");
    assert.ok(!rawJson.includes(WORKTREE_ROOT_MARKER), "must not expose marker filename");
    assert.ok(!rawJson.includes(WORKTREE_ROOT_REGISTRY), "must not expose registry filename");

    for (const secret of forbidden) {
        assert.ok(
            !rawJson.includes(secret),
            `response must not disclose ${JSON.stringify(secret)}: ${rawJson}`,
        );
    }
}

test("real cross-device creation, owner-only first registration, subfolders, forks/resends/linked, reopen inventory/removal, and preview contract", async (t) => {
    const tmpDev = lstatSync("/tmp", { bigint: true, throwIfNoEntry: false })?.dev;
    const varTmpDev = lstatSync("/var/tmp", { bigint: true, throwIfNoEntry: false })?.dev;

    if (tmpDev === undefined || varTmpDev === undefined || tmpDev === varTmpDev) {
        t.skip("requires distinct filesystems at /tmp and /var/tmp");

        return;
    }

    const dataBase = makeTempDirIn(t, "/tmp", "pp-3b-data-");
    const projBase = makeTempDirIn(t, "/var/tmp", "pp-3b-proj-");
    const dataDir = join(dataBase, "data");
    const projectsParent = join(projBase, "workspace");
    const repo = initRepo(join(projectsParent, "demo"));
    const subDir = join(repo, "packages", "app");
    const faux = scriptedModel();

    const app = await PocketApp.open({
        dataDir,
        defaultCwd: repo,
        supervised: false,
        browser: null,
        configureModels: (models) => models.registerNativeProvider(faux.provider),
        log: () => {},
    });

    t.after(() => app.close());

    const guest = app.config.addUser("Guest", "guest");
    const { base: url } = await startPrivateHttp(t, app);
    const expectedExtRoot = join(projectsParent, externalWorktreeRootName(app.canonicalDataDir));
    const gitObjectsBefore = gitIn(repo, "rev-list", "--all", "--objects");

    // 1. Read-only owner preview before first root registration: creates nothing on disk or in Git.
    const ownerPreRes = await fetch(
        `${url}/api/worktree-preview?cwd=${encodeURIComponent(subDir)}&dest=${encodeURIComponent(join(dataBase, "evil"))}`,
        { headers: authHeaders(app.config.ownerToken) },
    );

    assert.equal(ownerPreRes.status, 200);
    const ownerPreText = await ownerPreRes.text();
    const ownerPre = JSON.parse(ownerPreText) as WorktreePreviewView;

    assertNoInternalLeaks(ownerPreText, [join(dataBase, "evil")]);
    assert.equal(ownerPre.ok, true);
    assert.equal(ownerPre.status, "ready");
    assert.equal(ownerPre.placement?.mode, "project-volume");
    assert.equal(ownerPre.placement?.isOverride, false);
    assert.equal(ownerPre.placement?.sameVolumeAsProject, true);
    assert.equal(ownerPre.placement?.exists, false);
    assert.equal(ownerPre.placement?.destinationPath, expectedExtRoot);
    assert.equal(typeof ownerPre.space?.availableBytes, "number");
    assert.equal(typeof ownerPre.space?.estimatedBytes, "number");
    assert.equal(existsSync(expectedExtRoot), false, "preview must not create external root");
    assert.equal(
        existsSync(join(app.canonicalDataDir, WORKTREE_ROOT_REGISTRY)),
        false,
        "preview must not create registry",
    );
    assert.equal(existsSync(join(dataDir, "worktree-pending")), false);
    assert.equal(gitIn(repo, "rev-list", "--all", "--objects"), gitObjectsBefore);

    // 2. Non-owner before first registration: preview blocked without leaking host paths; creation refused 403.
    const guestPreRes = await fetch(
        `${url}/api/worktree-preview?cwd=${encodeURIComponent(subDir)}`,
        { headers: authHeaders(guest.token) },
    );

    assert.equal(guestPreRes.status, 200);
    const guestPreText = await guestPreRes.text();
    const guestPre = JSON.parse(guestPreText) as WorktreePreviewView;

    assertNoInternalLeaks(guestPreText, [
        expectedExtRoot,
        app.canonicalDataDir,
        externalWorktreeRootName(app.canonicalDataDir),
    ]);
    assert.equal(guestPre.ok, false);
    assert.equal(guestPre.status, "blocked");
    assert.equal(guestPre.code, "owner-required-for-new-root");
    assert.equal(guestPre.placement, undefined);

    const guestCreateDenied = await fetch(`${url}/api/sessions`, {
        method: "POST",
        headers: authHeaders(guest.token, true),
        body: JSON.stringify({ cwd: subDir, title: "Guest First", worktree: true }),
    });

    assert.equal(guestCreateDenied.status, 403);
    assert.equal(existsSync(expectedExtRoot), false);
    assert.equal(gitIn(repo, "branch", "--list", "pocket/*"), "");

    // 3. Owner creates worktree from subfolder: lands on /var/tmp beside repo, preserves subfolder, dataDir/worktrees stays empty.
    const ownerSession = await app.commands.createSession(
        owner(app),
        {
            cwd: subDir,
            title: "Owner Subfolder WT",
            worktree: true,
        },
        { model: { provider: "faux", modelId: "faux-1" } },
    );
    const wt1 = app.sessionMeta(ownerSession.id)!.worktree!;

    assert.equal(dirname(wt1.path), expectedExtRoot);
    assert.equal(app.cwdOf(ownerSession.id), join(wt1.path, "packages", "app"));
    assert.equal(existsSync(join(expectedExtRoot, WORKTREE_ROOT_MARKER)), true);
    assert.equal(existsSync(join(app.canonicalDataDir, WORKTREE_ROOT_REGISTRY)), true);
    assert.deepEqual(readdirSync(join(app.canonicalDataDir, "worktrees")), []);
    assert.equal(lstatSync(wt1.path, { bigint: true }).dev, varTmpDev);

    await say(app, ownerSession.id, "hello from worktree");
    const conv = await app.conversation(ownerSession.id);
    const entries = await conv.entries({}, 20, undefined, context);
    const userEntry = entries.items.find((each) => each.kind === "pi.user");

    assert.ok(userEntry !== undefined);

    // 4. Now that the owner registered the external root, non-owner preview succeeds (scrubbed) and fork/resend/linked all work!
    const guestConvPreviewRes = await fetch(
        `${url}/api/c/${String(ownerSession.id)}/worktree-preview?cwd=${encodeURIComponent(dataBase)}`,
        { headers: authHeaders(guest.token) },
    );

    assert.equal(guestConvPreviewRes.status, 200);
    const guestConvText = await guestConvPreviewRes.text();
    const guestConvPreview = JSON.parse(guestConvText) as WorktreePreviewView;

    assertNoInternalLeaks(guestConvText, [
        expectedExtRoot,
        wt1.path,
        app.canonicalDataDir,
        externalWorktreeRootName(app.canonicalDataDir),
    ]);
    assert.equal(guestConvPreview.ok, true);
    assert.equal(guestConvPreview.status, "ready");
    assert.equal(guestConvPreview.placement?.mode, "project-volume");
    assert.equal(guestConvPreview.placement?.exists, true);
    assert.equal(guestConvPreview.placement?.destinationPath, undefined);

    // Guest fork from worktree subfolder -> sibling in same external root, preserving subfolder.
    const forkRes = await fetch(`${url}/api/c/${String(ownerSession.id)}/fork`, {
        method: "POST",
        headers: authHeaders(guest.token, true),
        body: JSON.stringify({ worktree: true }),
    });

    assert.equal(forkRes.status, 200);
    const forked = (await forkRes.json()) as { id: number };
    const forkMeta = app.sessionMeta(forked.id as never);

    assert.ok(forkMeta?.worktree !== undefined);
    assert.equal(dirname(forkMeta.worktree.path), expectedExtRoot);
    assert.equal(app.cwdOf(forked.id as never), join(forkMeta.worktree.path, "packages", "app"));

    // Guest resend with worktree -> sibling in same external root.
    const resendRes = await fetch(`${url}/api/c/${String(ownerSession.id)}/resend`, {
        method: "POST",
        headers: authHeaders(guest.token, true),
        body: JSON.stringify({ entryId: userEntry.id, worktree: true }),
    });

    assert.equal(resendRes.status, 200);
    const resent = (await resendRes.json()) as { id: number };
    const resentMeta = app.sessionMeta(resent.id as never);

    assert.ok(resentMeta?.worktree !== undefined);
    assert.equal(dirname(resentMeta.worktree.path), expectedExtRoot);

    // Linked session started from owner worktree -> sibling in same external root.
    const linked = await app.linkedSessions.start(
        ownerSession.id,
        { title: "Worker", message: "do task", worktree: true },
        "cross-dev-linked-1",
    );

    assert.ok(linked.worktree !== undefined);
    assert.equal(dirname(linked.worktree.path), expectedExtRoot);

    // 5. Reopen PocketApp: external root verified, inventory sees worktrees, removeWorktree cleanly removes them.
    await app.close();
    const reopened = await PocketApp.open({
        dataDir,
        defaultCwd: repo,
        supervised: false,
        browser: null,
        configureModels: (models) => models.registerNativeProvider(faux.provider),
        log: () => {},
    });

    t.after(() => reopened.close());
    const inventory = await reopened.sessionCleanup.worktreeInventory(owner(reopened).id);

    assert.ok(
        inventory.roots?.some((r) => r.path === expectedExtRoot && r.state === "verified"),
        "external root verified after reopen",
    );
    assert.ok(inventory.folders.some((f) => f.path === wt1.path));

    await reopened.commands.removeWorktree(forked.id as never, owner(reopened), true);
    assert.equal(existsSync(forkMeta.worktree.path), false);
});

test("atomic space ledger across repos, reservation held through copies, LOCK_RACE retry, HEAD change refusal, and cleanup on failure", async (t) => {
    const base = makeTempDirIn(t, tmpdir(), "pp-3b-space-");
    const dataDir = join(base, "data");
    // Give each repo a ~1 MiB file so `estimatedBytes` (~1 MiB) + headroom (256 MiB) = ~257 MiB,
    // and reservation = ~1.25 MiB.
    const bigPayload = Buffer.alloc(1024 * 1024, 0x61);
    const repoA = initRepo(join(base, "repo-a"), { "blob.bin": bigPayload });
    const repoB = initRepo(join(base, "repo-b"), { "blob.bin": bigPayload });

    const bsize = 4096n;
    const oneWorktreeNeeded = BigInt(MIN_HEADROOM_BYTES + 2 * 1024 * 1024);
    let injectedAvailableBytes = oneWorktreeNeeded;

    const app = await PocketApp.open({
        dataDir,
        defaultCwd: repoA,
        supervised: false,
        browser: null,
        configureModels: (models) => models.registerNativeProvider(scriptedModel().provider),
        worktreeFsOps: {
            statfsSync: () => ({
                bsize,
                bavail: injectedAvailableBytes / bsize,
                blocks: (injectedAvailableBytes * 4n) / bsize,
            }),
        },
        log: () => {},
    });

    t.after(async () => {
        setWorktreeGitForTest(undefined);
        await app.close();
    });

    const volKey = `dev:${lstatSync(app.canonicalDataDir, { bigint: true }).dev.toString()}`;

    // 1. Low-space refusal before checkout, pending records, or Git branches.
    injectedAvailableBytes = BigInt(MIN_HEADROOM_BYTES - 1024 * 1024);
    await assert.rejects(
        app.commands.createSession(owner(app), { cwd: repoA, title: "Too Small", worktree: true }),
        (error: unknown) => (error as { status?: number }).status === 409,
    );
    assert.equal(app.worktreeSpaceLedger.reservedBytes(volKey), 0);
    assert.equal(gitIn(repoA, "branch", "--list", "pocket/*"), "");
    assert.equal(existsSync(join(dataDir, "worktree-pending")), false);

    // 2. Two concurrent sessions on DIFFERENT repos sharing one drive: room for exactly one.
    // Available = 256 MiB + 1.5 MiB: first needs ~257.01 MiB (fits, reserves ~1.26 MiB);
    // second sees ~256.24 MiB effective < ~257.01 MiB required -> refused!
    injectedAvailableBytes = BigInt(MIN_HEADROOM_BYTES + Math.floor(1.5 * 1024 * 1024));
    // Add a modified file to repoA so `git stash apply` runs after `worktree add`.
    writeFileSync(join(repoA, "packages", "app", "index.ts"), "export const v = 2;\n");

    let stashEntered!: () => void;
    let releaseStash!: () => void;
    const atStash = new Promise<void>((resolve) => {
        stashEntered = resolve;
    });
    const allowStash = new Promise<void>((resolve) => {
        releaseStash = resolve;
    });

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "stash" && args[1] === "apply") {
            stashEntered();
            await allowStash;
        }

        return runGit(cwd, args, options);
    });

    const startA = app.commands.createSession(owner(app), {
        cwd: repoA,
        title: "Concurrent A",
        worktree: true,
    });

    await atStash;
    // Reservation MUST still be held while A is in `stash apply` / copies!
    const reservedDuringCopies = app.worktreeSpaceLedger.reservedBytes(volKey);

    assert.ok(reservedDuringCopies > 1024 * 1024, "reservation held through copies");

    // Live preview reflects the in-flight reservation and reports low-space for repoB.
    const livePreviewB = await app.commands.previewWorktree(owner(app), repoB);

    assert.equal(livePreviewB.ok, false);
    assert.equal(livePreviewB.status, "low-space");
    assert.equal(livePreviewB.space?.inFlightReservedBytes, reservedDuringCopies);

    // Repo B on the same volume is atomically refused with zero side effects.
    await assert.rejects(
        app.commands.createSession(owner(app), {
            cwd: repoB,
            title: "Concurrent B",
            worktree: true,
        }),
        (error: unknown) => (error as { status?: number }).status === 409,
    );
    assert.equal(gitIn(repoB, "branch", "--list", "pocket/*"), "");

    releaseStash();
    const doneA = await startA;

    assert.ok(app.sessionMeta(doneA.id)?.worktree !== undefined);
    assert.equal(app.worktreeSpaceLedger.reservedBytes(volKey), 0, "released in finally");

    // 3. LOCK_RACE retry: rechecks space/policy without double-reservation, and releases on failure.
    injectedAvailableBytes = BigInt(MIN_HEADROOM_BYTES + 10 * 1024 * 1024);
    let addAttempts = 0;

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "add") {
            addAttempts++;

            if (addAttempts === 1) {
                throw new GitError("Unable to create '.git/index.lock': File exists.", 128);
            }

            // Inside retry add: exactly one reservation should be held (no double reservation).
            assert.equal(
                app.worktreeSpaceLedger.reservedBytes(volKey),
                reservedDuringCopies,
                "retry must not double-reserve",
            );
        }

        return runGit(cwd, args, options);
    });

    const retried = await app.commands.createSession(owner(app), {
        cwd: repoA,
        title: "Lock Race Retry",
        worktree: true,
    });

    assert.equal(addAttempts, 2);
    assert.ok(app.sessionMeta(retried.id)?.worktree !== undefined);
    assert.equal(app.worktreeSpaceLedger.reservedBytes(volKey), 0);

    // 4. HEAD change between `snapshotSource` and `prepareAdd` refuses stale snapshot with no leak or branch.
    let afterStash!: () => void;
    let resumeAfterStash!: () => void;
    const stashDone = new Promise<void>((resolve) => {
        afterStash = resolve;
    });
    const allowContinue = new Promise<void>((resolve) => {
        resumeAfterStash = resolve;
    });
    let headAdds = 0;

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "add") {
            headAdds++;
        }

        const out = await runGit(cwd, args, options);

        if (args[0] === "stash" && args[1] === "create") {
            afterStash();
            await allowContinue;
        }

        return out;
    });

    const staleHeadAttempt = app.commands.createSession(owner(app), {
        cwd: repoB,
        title: "Stale Head Waiter",
        worktree: true,
    });

    await stashDone;
    writeFileSync(join(repoB, "packages", "app", "index.ts"), "export const v = 99;\n");
    gitIn(repoB, "add", "-A");
    gitIn(repoB, "commit", "-qm", "advance head");
    resumeAfterStash();

    await assert.rejects(
        staleHeadAttempt,
        (error: unknown) =>
            (error as { status?: number; message?: string }).status === 409 &&
            /changed while preparing/i.test((error as { message?: string }).message ?? ""),
    );
    assert.equal(headAdds, 0, "stale HEAD must refuse before running git worktree add");
    assert.equal(app.worktreeSpaceLedger.reservedBytes(volKey), 0);

    // 5. Post-add failure (stash apply throws) cleans up worktree and releases reservation.
    writeFileSync(join(repoA, "packages", "app", "index.ts"), "export const v = 3;\n");
    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "stash" && args[1] === "apply") {
            throw new GitError("simulated stash apply failure", 1);
        }

        return runGit(cwd, args, options);
    });

    const wtEntriesBeforeFail = readdirSync(join(app.canonicalDataDir, "worktrees"));

    await assert.rejects(
        app.commands.createSession(owner(app), { cwd: repoA, title: "Stash Boom", worktree: true }),
        (error: unknown) => (error as { status?: number }).status === 500,
    );
    assert.equal(app.worktreeSpaceLedger.reservedBytes(volKey), 0);
    assert.deepEqual(readdirSync(join(app.canonicalDataDir, "worktrees")), wtEntriesBeforeFail);
});

test("preview authorization, disabled no-lookup, remote/private guards, override visibility, and malformed registry fail-closed", async (t) => {
    const base = makeTempDirIn(t, tmpdir(), "pp-3b-prev-");
    const dataDir = join(base, "data");
    const overrideDir = join(base, "override-parent");
    const repo = initRepo(join(base, "repo"));

    mkdirSync(overrideDir, { recursive: true, mode: 0o700 });

    const app = await PocketApp.open({
        dataDir,
        defaultCwd: repo,
        worktreesDir: overrideDir,
        supervised: false,
        browser: null,
        configureModels: (models) => models.registerNativeProvider(scriptedModel().provider),
        log: () => {},
    });

    t.after(() => app.close());

    const ownerSession = await app.commands.createSession(owner(app), {
        cwd: repo,
        title: "Base Session",
    });
    const viewer = app.config.addUser("Viewer", "viewer");
    const guest = app.config.addUser("Guest", "guest");
    const singleSessionGuest = app.config.addUser("Invited", "guest", [String(ownerSession.id)]);
    const { base: url } = await startPrivateHttp(t, app);

    // 1. Unauthorized callers denied before any disclosure.
    assert.equal((await fetch(`${url}/api/worktree-preview`)).status, 401);
    assert.equal(
        (await fetch(`${url}/api/worktree-preview`, { headers: authHeaders(viewer.token) })).status,
        403,
    );
    assert.equal(
        (
            await fetch(`${url}/api/worktree-preview`, {
                headers: authHeaders(singleSessionGuest.token),
            })
        ).status,
        403,
    );
    assert.equal(
        (
            await fetch(`${url}/api/c/${String(ownerSession.id)}/worktree-preview`, {
                headers: authHeaders(viewer.token),
            })
        ).status,
        403,
    );
    assert.equal(
        (
            await fetch(`${url}/api/c/${String(ownerSession.id)}/worktree-preview`, {
                headers: authHeaders(singleSessionGuest.token),
            })
        ).status,
        403,
    );

    // 2. Non-owner remote workspace & private managed worktree path (including symlink) denied 403.
    assert.equal(
        (
            await fetch(
                `${url}/api/worktree-preview?cwd=${encodeURIComponent("ssh://host/repo")}`,
                {
                    headers: authHeaders(guest.token),
                },
            )
        ).status,
        403,
    );

    const ownerRemoteRes = await fetch(
        `${url}/api/worktree-preview?cwd=${encodeURIComponent("ssh://host/repo")}`,
        { headers: authHeaders(app.config.ownerToken) },
    );

    assert.equal(ownerRemoteRes.status, 200);
    assert.equal(((await ownerRemoteRes.json()) as WorktreePreviewView).status, "remote");

    const privateLink = join(base, "sneaky-link");

    symlinkSync(join(app.canonicalDataDir, "worktrees"), privateLink);
    assert.equal(
        (
            await fetch(`${url}/api/worktree-preview?cwd=${encodeURIComponent(privateLink)}`, {
                headers: authHeaders(guest.token),
            })
        ).status,
        403,
    );

    // 3. Explicit override preview: owner sees destinationPath & isOverride=true; guest sees isOverride=true without path!
    const ownerOverrideText = await (
        await fetch(`${url}/api/worktree-preview?cwd=${encodeURIComponent(repo)}`, {
            headers: authHeaders(app.config.ownerToken),
        })
    ).text();
    const ownerOverride = JSON.parse(ownerOverrideText) as WorktreePreviewView;

    assertNoInternalLeaks(ownerOverrideText, []);
    assert.equal(ownerOverride.ok, true);
    assert.equal(ownerOverride.placement?.mode, "override");
    assert.equal(ownerOverride.placement?.isOverride, true);
    assert.equal(
        ownerOverride.placement?.destinationPath,
        join(overrideDir, externalWorktreeRootName(app.canonicalDataDir)),
    );

    const guestOverrideText = await (
        await fetch(`${url}/api/worktree-preview?cwd=${encodeURIComponent(repo)}`, {
            headers: authHeaders(guest.token),
        })
    ).text();
    const guestOverride = JSON.parse(guestOverrideText) as WorktreePreviewView;

    assertNoInternalLeaks(guestOverrideText, [
        overrideDir,
        app.canonicalDataDir,
        externalWorktreeRootName(app.canonicalDataDir),
    ]);
    assert.equal(guestOverride.ok, true);
    assert.equal(guestOverride.placement?.mode, "override");
    assert.equal(guestOverride.placement?.isOverride, true);
    assert.equal(guestOverride.placement?.destinationPath, undefined);

    // 4. Disabled switch: zero filesystem lookup (even nonexistent cwd returns 200 disabled, no placement/space).
    await app.setWorktreesEnabled(owner(app), false);
    const disabledRes = await fetch(
        `${url}/api/worktree-preview?cwd=${encodeURIComponent(join(base, "does-not-exist"))}`,
        { headers: authHeaders(guest.token) },
    );

    assert.equal(disabledRes.status, 200);
    const disabled = (await disabledRes.json()) as WorktreePreviewView;

    assert.equal(disabled.ok, false);
    assert.equal(disabled.status, "disabled");
    assert.equal(disabled.code, "worktrees-disabled");
    assert.equal(disabled.reason, WORKTREES_DISABLED_MESSAGE);
    assert.equal(disabled.placement, undefined);
    assert.equal(disabled.space, undefined);

    // Re-enable without restart: ordinary session does not take a worktree by default.
    await app.setWorktreesEnabled(owner(app), true);
    const plainAfter = await app.commands.createSession(owner(app), { cwd: repo, title: "Plain" });

    assert.equal(app.sessionMeta(plainAfter.id)?.worktree, undefined);

    // 5. Malformed registry is NOT coerced into 'absent': blocks external override preview & creation without leaks.
    writeFileSync(join(app.canonicalDataDir, WORKTREE_ROOT_REGISTRY), "{corrupt-json");
    const guestBrokenText = await (
        await fetch(`${url}/api/worktree-preview?cwd=${encodeURIComponent(repo)}`, {
            headers: authHeaders(guest.token),
        })
    ).text();
    const guestBroken = JSON.parse(guestBrokenText) as WorktreePreviewView;

    assertNoInternalLeaks(guestBrokenText, [overrideDir, app.canonicalDataDir, "corrupt-json"]);
    assert.equal(guestBroken.ok, false);
    assert.equal(guestBroken.status, "blocked");
    assert.equal(guestBroken.code, "untrusted-existing-root");

    await assert.rejects(
        app.commands.createSession(owner(app), { cwd: repo, title: "Blocked Reg", worktree: true }),
        (error: unknown) => (error as { status?: number }).status === 409,
    );
    assert.equal(
        existsSync(join(overrideDir, externalWorktreeRootName(app.canonicalDataDir))),
        false,
        "must not create external root when registry is malformed",
    );
    assert.equal(gitIn(repo, "branch", "--list", "pocket/*"), "");
    // Confirm the test never used legacy basename on override root or leaked a temp file.
    assert.equal(basename(overrideDir), "override-parent");
});
