import {
    cleanUp,
    context,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import type { BackgroundView } from "../src/server/background.ts";
import { ConfigStore } from "../src/server/config.ts";
import { DeletedDoc, SessionsDoc } from "../src/server/docs.ts";
import { git as runGit } from "../src/server/git.ts";
import { createHandler } from "../src/server/http.ts";
import type { AutoCleanupStatus } from "../src/server/worktree-auto-cleanup.ts";
import type { WorktreeInventory } from "../src/server/worktree-inventory.ts";
import { setWorktreeGitForTest } from "../src/server/worktrees.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const dataDir = join(root, "data");
const repo = join(root, "repo");
const outsideDir = join(root, "outside-secret");

let app: Awaited<ReturnType<typeof openApp>>;
let server: Server;
let base = "";
let guestToken = "";
let guestUserId = "";

const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function start(): Promise<void> {
    app = await openApp(scriptedModel(), dataDir);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function stop(): Promise<void> {
    server.closeAllConnections();
    server.close();
    await app.close();
}

async function call(path: string, body?: unknown, token = app.config.ownerToken) {
    const response = await fetch(`${base}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, data: (await response.json()) as Record<string, any> };
}

async function createWorktreeSession(
    title: string,
    asUser = owner(app),
    cwd = repo,
): Promise<ConversationId> {
    const { id } = await app.commands.createSession(asUser, {
        cwd,
        title,
        worktree: true,
    });

    await app.commands.configure(id, asUser, {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    return id;
}

async function archiveAndAge(
    id: ConversationId,
    ageDays: number,
    options: { clearCreatedBy?: boolean; linkedFrom?: number } = {},
): Promise<void> {
    await app.commands.updateSession(id, owner(app), { archived: true });
    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(id)]!;

        meta.updatedAt = Date.now() - ageDays * DAY_MS;

        if (options.clearCreatedBy) {
            delete meta.createdBy;
        }

        if (options.linkedFrom !== undefined) {
            meta.linkedFrom = { id: options.linkedFrom };
        }
    }, context);
}

before(async () => {
    mkdirSync(repo, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.txt"), "do-not-traverse\n");

    gitIn(repo, "init", "-q");
    gitIn(repo, "config", "core.autocrlf", "false");
    gitIn(repo, "config", "user.email", "t@example.com");
    gitIn(repo, "config", "user.name", "T");
    writeFileSync(join(repo, ".gitignore"), "*.ignored\nignored-dir/\n.env\n");
    writeFileSync(join(repo, "main.ts"), "export const v = 1;\n");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-qm", "init");

    await start();
    const added = app.config.addUser("Gale", "guest");

    guestToken = added.token;
    guestUserId = added.user.id;
});

after(async () => {
    setWorktreeGitForTest();
    app?.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest();
    app?.sessionCleanup.autoWorktreeCleanup.setBudgetForTest();
    await stop();
    cleanUp();
});

test("owner-only routes and core APIs reject guests; auto-cleanup is disabled by default", async () => {
    assert.equal(
        (await call("/api/x/session-cleanup/worktree-inventory", {}, guestToken)).status,
        404,
    );
    assert.equal(
        (await call("/api/x/session-cleanup/auto-cleanup", undefined, guestToken)).status,
        404,
    );
    assert.equal(
        (await call("/api/x/session-cleanup/auto-cleanup-preview", {}, guestToken)).status,
        404,
    );
    assert.equal(
        (await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: true }, guestToken))
            .status,
        404,
    );

    await assert.rejects(app.sessionCleanup.worktreeInventory(guestUserId), { status: 403 });
    assert.throws(() => app.sessionCleanup.autoWorktreeCleanupStatus(guestUserId), { status: 403 });
    assert.throws(() => app.sessionCleanup.setAutoWorktreeCleanup(guestUserId, { enabled: true }), {
        status: 403,
    });
    await assert.rejects(app.sessionCleanup.previewAutoWorktreeCleanup(guestUserId), {
        status: 403,
    });

    const initial = await call("/api/x/session-cleanup/auto-cleanup");

    assert.equal(initial.status, 200);
    const status = initial.data.autoCleanup as AutoCleanupStatus;

    assert.equal(status.config.enabled, false);
    assert.equal(status.config.idleDays, 30);
    assert.equal(status.lastOutcome, null);

    // Conservative idle threshold validation.
    assert.equal(
        (await call("/api/x/session-cleanup/auto-cleanup-config", { idleDays: 0 })).status,
        400,
    );
    assert.equal(
        (await call("/api/x/session-cleanup/auto-cleanup-config", { idleDays: 6 })).status,
        400,
    );
    assert.equal(
        (await call("/api/x/session-cleanup/auto-cleanup-config", { idleDays: 366 })).status,
        400,
    );
    assert.equal(
        (await call("/api/x/session-cleanup/auto-cleanup-config", { idleDays: 14.5 })).status,
        400,
    );
    assert.equal(
        (await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: "yes" })).status,
        400,
    );
});

test("worktree inventory reconciles folders, orphans without invoking untrusted git, symlinks, stale Git records, and Pocket branches", async () => {
    const activeId = await createWorktreeSession("Active work");
    const eligibleId = await createWorktreeSession("Archived clean");
    const dirtyId = await createWorktreeSession("Archived dirty");
    const lockedId = await createWorktreeSession("Archived locked");
    const missingId = await createWorktreeSession("Missing folder");

    await archiveAndAge(eligibleId, 40);
    await archiveAndAge(dirtyId, 40);
    await archiveAndAge(lockedId, 40);
    await archiveAndAge(missingId, 40);

    const eligibleTree = app.sessionMeta(eligibleId)!.worktree!;
    const dirtyTree = app.sessionMeta(dirtyId)!.worktree!;
    const lockedTree = app.sessionMeta(lockedId)!.worktree!;
    const missingTree = app.sessionMeta(missingId)!.worktree!;

    writeFileSync(join(dirtyTree.path, "untracked.txt"), "wip\n");
    gitIn(repo, "worktree", "lock", "--reason", "manual hold", lockedTree.path);

    // Externally delete missingTree so Git marks it prunable.
    rmSync(missingTree.path, { recursive: true, force: true });

    // Create an unmatched Pocket branch in the known repo.
    gitIn(repo, "branch", "pocket/unmatched-branch");

    // Create an abandoned orphan folder inside `<dataDir>/worktrees/` with hostile git config/hook sentinel.
    const worktreesRoot = app.managedStorage.root("worktrees");
    const orphanDir = join(worktreesRoot, "abandoned-rogue-123456");
    const markerFile = join(root, "untrusted-git-ran.marker");
    const evilScript = join(root, "evil-fsmonitor.sh");

    writeFileSync(evilScript, `#!/bin/sh\necho pwned > "${markerFile}"\n`);
    chmodSync(evilScript, 0o755);
    mkdirSync(join(orphanDir, ".git"), { recursive: true });
    writeFileSync(
        join(orphanDir, ".git", "config"),
        `[core]\n\tfsmonitor = ${evilScript}\n\thooksPath = ${root}\n`,
    );
    writeFileSync(join(orphanDir, "stray.txt"), "leftover data\n");

    // Create a symlink inside `<dataDir>/worktrees/` pointing outside.
    const symlinkPath = join(worktreesRoot, "escape-symlink");

    symlinkSync(outsideDir, symlinkPath, "dir");

    // Create a pending creation record for another folder.
    const pendingDir = join(worktreesRoot, "half-made-abcdef");
    const pendingMetaDir = join(dataDir, "worktree-pending");

    mkdirSync(pendingDir, { recursive: true });
    mkdirSync(pendingMetaDir, { recursive: true });
    writeFileSync(
        join(pendingMetaDir, "half-made-abcdef.json"),
        JSON.stringify({
            path: pendingDir,
            branch: "pocket/half-made-abcdef",
            source: repo,
            base: gitIn(repo, "rev-parse", "HEAD"),
        }),
    );

    const response = await call("/api/x/session-cleanup/worktree-inventory", {});

    assert.equal(response.status, 200);
    const inv = response.data.inventory as WorktreeInventory;

    assert.equal(inv.rootError, undefined);
    assert.equal(existsSync(markerFile), false, "abandoned folder git config/hooks must NEVER run");

    const byPath = new Map(inv.folders.map((entry) => [entry.path, entry]));
    const activeEntry = byPath.get(app.sessionMeta(activeId)!.worktree!.path)!;
    const eligibleEntry = byPath.get(eligibleTree.path)!;
    const dirtyEntry = byPath.get(dirtyTree.path)!;
    const lockedEntry = byPath.get(lockedTree.path)!;
    const missingEntry = byPath.get(missingTree.path)!;
    const orphanEntry = byPath.get(orphanDir)!;
    const linkEntry = byPath.get(symlinkPath)!;
    const pendingEntry = byPath.get(pendingDir)!;

    assert.equal(activeEntry.eligibleForRemoval, false);
    assert.match(activeEntry.protectedReason!, /active/i);

    assert.equal(eligibleEntry.eligibleForRemoval, true);
    assert.equal(eligibleEntry.gitState, "clean");
    assert.ok((eligibleEntry.bytes ?? 0) > 0);

    assert.equal(dirtyEntry.eligibleForRemoval, false);
    assert.equal(dirtyEntry.gitState, "untracked");

    assert.equal(lockedEntry.eligibleForRemoval, false);
    assert.equal(lockedEntry.gitState, "locked");
    assert.match(lockedEntry.protectedReason!, /manual hold/i);

    assert.equal(missingEntry.eligibleForRemoval, false);
    assert.equal(missingEntry.gitState, "missing");

    assert.equal(orphanEntry.kind, "orphan");
    assert.equal(orphanEntry.ownership.status, "unknown");
    assert.equal(orphanEntry.eligibleForRemoval, false);
    assert.equal(orphanEntry.gitState, "not-checked");

    assert.equal(linkEntry.kind, "ambiguous");
    assert.equal(linkEntry.ownership.status, "unknown");
    assert.equal(linkEntry.eligibleForRemoval, false);
    assert.equal(linkEntry.bytes, undefined, "symlink target is never traversed");
    assert.match(linkEntry.protectedReason!, /symlink/i);

    assert.equal(pendingEntry.kind, "pending-creation");
    assert.equal(pendingEntry.eligibleForRemoval, false);

    // Stale Git registration detected for externally removed worktree.
    assert.ok(
        inv.staleRegistrations.some(
            (reg) => reg.branch === missingTree.branch && reg.status === "prunable",
        ),
        "stale prunable Git registration is reported",
    );

    // Unmatched Pocket branch detected honestly as unknown ownership.
    const unmatched = inv.branches.find((b) => b.branch === "pocket/unmatched-branch");

    assert.ok(unmatched !== undefined);
    assert.equal(unmatched.state, "unknown");
    assert.equal(unmatched.ownership.status, "unknown");

    // Clean up our synthetic artifacts before subsequent tests.
    rmSync(orphanDir, { recursive: true, force: true });
    rmSync(symlinkPath, { force: true });
    rmSync(pendingDir, { recursive: true, force: true });
    rmSync(join(pendingMetaDir, "half-made-abcdef.json"), { force: true });
    gitIn(repo, "worktree", "unlock", lockedTree.path);
    await app.commands.removeWorktree(activeId, owner(app), true);
    await app.commands.removeWorktree(eligibleId, owner(app), true);
    await app.commands.removeWorktree(dirtyId, owner(app), true);
    await app.commands.removeWorktree(lockedId, owner(app), true);
    await app.commands.finishWorktreeRemovals();
    gitIn(repo, "worktree", "prune");
    gitIn(repo, "branch", "-D", "pocket/unmatched-branch");
});

test("automatic cleanup: positive removal preserves session, history, and branch; strict negative cases all stay untouched", async () => {
    // 1. Positive candidate: clean, owner-owned, archived, idle 40 days.
    const cleanEligible = await createWorktreeSession("Clean idle archived");

    await say(app, cleanEligible, "keep my transcript history");
    // Wait past PocketApp's debounced moveUp timer before backdating updatedAt in the test fixture.
    await new Promise((resolve) => setTimeout(resolve, 350));
    await archiveAndAge(cleanEligible, 40);
    const cleanTree = app.sessionMeta(cleanEligible)!.worktree!;

    // 2. Negative: active (unarchived) session.
    const activeSess = await createWorktreeSession("Active session");

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(activeSess)]!.updatedAt = Date.now() - 45 * DAY_MS;
    }, context);
    const activeTree = app.sessionMeta(activeSess)!.worktree!;

    // 3. Negative: archived but only 10 days old (< 30d threshold).
    const recentArchived = await createWorktreeSession("Recent archived");

    await archiveAndAge(recentArchived, 10);
    const recentTree = app.sessionMeta(recentArchived)!.worktree!;

    // 4. Negative: tracked modification.
    const dirtyTracked = await createWorktreeSession("Dirty tracked");

    await archiveAndAge(dirtyTracked, 45);
    const dirtyTrackedTree = app.sessionMeta(dirtyTracked)!.worktree!;

    writeFileSync(join(dirtyTrackedTree.path, "main.ts"), "export const v = 2;\n");

    // 5. Negative: untracked file.
    const untrackedSess = await createWorktreeSession("Has untracked");

    await archiveAndAge(untrackedSess, 45);
    const untrackedTree = app.sessionMeta(untrackedSess)!.worktree!;

    writeFileSync(join(untrackedTree.path, "notes.txt"), "untracked work\n");

    // 6. Negative: ordinary gitignored file (auto-cleanup MUST NOT delete ignored data!).
    const ignoredFileSess = await createWorktreeSession("Has ignored file");

    await archiveAndAge(ignoredFileSess, 45);
    const ignoredFileTree = app.sessionMeta(ignoredFileSess)!.worktree!;

    writeFileSync(join(ignoredFileTree.path, "cache.ignored"), "keep ignored data\n");

    // 7. Negative: gitignored .env file.
    const ignoredEnvSess = await createWorktreeSession("Has ignored env");

    await archiveAndAge(ignoredEnvSess, 45);
    const ignoredEnvTree = app.sessionMeta(ignoredEnvSess)!.worktree!;

    writeFileSync(join(ignoredEnvTree.path, ".env"), "SECRET=1\n");

    // 8. Negative: Git-locked worktree.
    const lockedSess = await createWorktreeSession("Git locked");

    await archiveAndAge(lockedSess, 45);
    const lockedTree = app.sessionMeta(lockedSess)!.worktree!;

    gitIn(repo, "worktree", "lock", lockedTree.path);

    // 9. Negative: detached HEAD.
    const detachedSess = await createWorktreeSession("Detached head");

    await archiveAndAge(detachedSess, 45);
    const detachedTree = app.sessionMeta(detachedSess)!.worktree!;

    gitIn(detachedTree.path, "checkout", "--detach", "-q");

    // 10. Negative: unknown/missing ownership (`createdBy` absent).
    const unknownOwnerSess = await createWorktreeSession("Missing owner");

    await archiveAndAge(unknownOwnerSess, 45, { clearCreatedBy: true });
    const unknownOwnerTree = app.sessionMeta(unknownOwnerSess)!.worktree!;

    // 11. Negative: other user's (guest's) session.
    const guestUser = app.config.userById(guestUserId)!;
    const guestSess = await createWorktreeSession("Guest work", guestUser);

    await archiveAndAge(guestSess, 45);
    const guestTree = app.sessionMeta(guestSess)!.worktree!;

    // 12. Negative: shared worktree (another session working in it).
    const sharedSess = await createWorktreeSession("Shared worktree");

    await archiveAndAge(sharedSess, 45);
    const sharedTree = app.sessionMeta(sharedSess)!.worktree!;
    const sharerSess = await newSession(app, sharedTree.path);

    // 13. Negative: active linked lead session.
    const activeLead = await newSession(app, repo);
    const linkedWorker = await createWorktreeSession("Linked worker");

    await archiveAndAge(linkedWorker, 45, { linkedFrom: Number(activeLead) });
    const linkedWorkerTree = app.sessionMeta(linkedWorker)!.worktree!;

    // 14. Negative: fresh git commit on branch inside idle window even though session updatedAt is old.
    const freshCommitSess = await createWorktreeSession("Recent branch commit");

    await archiveAndAge(freshCommitSess, 45);
    const freshCommitTree = app.sessionMeta(freshCommitSess)!.worktree!;

    writeFileSync(join(freshCommitTree.path, "committed.ts"), "export const fresh = true;\n");
    gitIn(freshCommitTree.path, "add", "committed.ts");
    gitIn(freshCommitTree.path, "commit", "-qm", "fresh terminal commit");

    // 15. Negative: orphan folder in worktrees root and stale Git registration must stay untouched.
    const orphanPath = join(app.managedStorage.root("worktrees"), "manual-orphan-folder");

    mkdirSync(orphanPath, { recursive: true });
    writeFileSync(join(orphanPath, "keep.txt"), "orphan\n");

    // Disabled by default: sweep does nothing.
    assert.equal(await app.sessionCleanup.runAutoWorktreeCleanup("scheduled"), null);
    assert.equal(existsSync(cleanTree.path), true);

    // Preview before opt-in: shows ONLY cleanEligible as eligible and deletes nothing.
    const previewRes = await call("/api/x/session-cleanup/auto-cleanup-preview", { idleDays: 30 });

    assert.equal(previewRes.status, 200);
    assert.deepEqual(
        previewRes.data.preview.eligible.map((item: { sessionId: number }) => item.sessionId),
        [Number(cleanEligible)],
        `preview: ${JSON.stringify(previewRes.data.preview)}`,
    );
    assert.equal(existsSync(cleanTree.path), true, "preview never deletes anything");

    // Opt in explicitly (30 days).
    const enableRes = await call("/api/x/session-cleanup/auto-cleanup-config", {
        enabled: true,
        idleDays: 30,
    });

    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.data.autoCleanup.config.enabled, true);
    assert.equal(enableRes.data.autoCleanup.config.idleDays, 30);

    // Run one bounded sweep (and test non-overlapping coalescing with a concurrent call).
    const [outcome, concurrent] = await Promise.all([
        app.sessionCleanup.runAutoWorktreeCleanup("scheduled"),
        app.sessionCleanup.runAutoWorktreeCleanup("scheduled"),
    ]);

    assert.ok(outcome !== null);
    assert.deepEqual(concurrent, outcome, "concurrent sweeps coalesce instead of overlapping");
    assert.deepEqual(
        outcome.removed.map((item) => item.sessionId),
        [Number(cleanEligible)],
    );

    // Positive assertions: folder removed, session + transcript + branch preserved, cwd moved back.
    assert.equal(existsSync(cleanTree.path), false, "eligible clean idle worktree removed");
    assert.ok(app.sessionMeta(cleanEligible) !== undefined, "session record preserved");
    assert.equal(app.sessionMeta(cleanEligible)!.worktree, undefined, "worktree detached cleanly");
    assert.equal(app.cwdOf(cleanEligible), repo, "session moved back to source repo");
    assert.ok(
        (await modelTexts(app, cleanEligible)).some((text) =>
            text.includes("keep my transcript history"),
        ),
        "transcript history preserved",
    );
    assert.equal(
        gitIn(repo, "branch", "--list", cleanTree.branch),
        cleanTree.branch,
        "Git branch preserved",
    );

    // Negative assertions: EVERY protected worktree & orphan MUST still exist untouched!
    for (const [label, path] of [
        ["active session", activeTree.path],
        ["recent archived", recentTree.path],
        ["dirty tracked", dirtyTrackedTree.path],
        ["untracked file", untrackedTree.path],
        ["ignored file", ignoredFileTree.path],
        ["ignored .env", ignoredEnvTree.path],
        ["git locked", lockedTree.path],
        ["detached HEAD", detachedTree.path],
        ["unknown owner", unknownOwnerTree.path],
        ["guest session", guestTree.path],
        ["shared worktree", sharedTree.path],
        ["linked worker", linkedWorkerTree.path],
        ["fresh commit", freshCommitTree.path],
        ["orphan folder", orphanPath],
    ] as const) {
        assert.equal(existsSync(path), true, `protected case must stay: ${label}`);
    }

    assert.equal(
        existsSync(join(ignoredFileTree.path, "cache.ignored")),
        true,
        "ignored file data preserved",
    );
    assert.equal(
        existsSync(join(untrackedTree.path, "notes.txt")),
        true,
        "untracked file data preserved",
    );

    // Check skip reasons are recorded honestly.
    const skippedById = new Map(outcome.skipped.map((item) => [item.sessionId, item.reason]));

    assert.match(skippedById.get(Number(recentArchived))!, /less than 30 days/i);
    assert.match(skippedById.get(Number(dirtyTracked))!, /uncommitted changes/i);
    assert.match(skippedById.get(Number(untrackedSess))!, /untracked/i);
    assert.match(skippedById.get(Number(ignoredFileSess))!, /ignored files/i);
    assert.match(skippedById.get(Number(ignoredEnvSess))!, /\.env/i);
    assert.match(skippedById.get(Number(lockedSess))!, /locked/i);
    assert.match(skippedById.get(Number(detachedSess))!, /Pocket branch/i);
    assert.match(skippedById.get(Number(unknownOwnerSess))!, /ownership is unknown/i);
    assert.match(skippedById.get(Number(guestSess))!, /another user/i);
    assert.match(skippedById.get(Number(sharedSess))!, /Another session works/i);
    assert.match(skippedById.get(Number(linkedWorker))!, /Linked lead/i);
    assert.match(skippedById.get(Number(freshCommitSess))!, /commits newer than 30 days/i);

    // Settings & last outcome persist across restart; disabling persists and stops sweeps.
    await stop();
    await start();
    const afterRestart = (await call("/api/x/session-cleanup/auto-cleanup")).data
        .autoCleanup as AutoCleanupStatus;

    assert.equal(afterRestart.config.enabled, true);
    assert.equal(afterRestart.config.idleDays, 30);
    assert.ok(afterRestart.lastOutcome !== null);
    assert.equal(afterRestart.lastOutcome.removed.length, 1);

    await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: false });
    assert.equal(app.config.worktreeAutoCleanup.enabled, false);
    assert.equal(await app.sessionCleanup.runAutoWorktreeCleanup("scheduled"), null);

    // Cleanup synthetic sessions for the next test.
    rmSync(orphanPath, { recursive: true, force: true });
    gitIn(repo, "worktree", "unlock", lockedTree.path);
    await app.commands.updateSession(sharerSess, owner(app), { archived: true });
    await app.sessionCleanup.remove(owner(app).id, [sharerSess]);

    for (const id of [
        activeSess,
        recentArchived,
        dirtyTracked,
        untrackedSess,
        ignoredFileSess,
        ignoredEnvSess,
        lockedSess,
        detachedSess,
        unknownOwnerSess,
        guestSess,
        sharedSess,
        linkedWorker,
        freshCommitSess,
    ]) {
        if (app.sessionMeta(id)?.worktree !== undefined) {
            await app.commands.removeWorktree(id, owner(app), true);
        }
    }
});

test("activity races: revalidation immediately before removal aborts on dirty write, unarchive, sharing, or disable", async () => {
    const raceDirty = await createWorktreeSession("Race dirty");
    const raceUnarchive = await createWorktreeSession("Race unarchive");
    const raceShare = await createWorktreeSession("Race share");
    const raceDisable = await createWorktreeSession("Race disable");

    await archiveAndAge(raceDirty, 45);
    await archiveAndAge(raceUnarchive, 45);
    await archiveAndAge(raceShare, 45);
    await archiveAndAge(raceDisable, 45);

    const dirtyPath = app.sessionMeta(raceDirty)!.worktree!.path;
    const unarchivePath = app.sessionMeta(raceUnarchive)!.worktree!.path;
    const sharePath = app.sessionMeta(raceShare)!.worktree!.path;
    const disablePath = app.sessionMeta(raceDisable)!.worktree!.path;

    await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: true, idleDays: 30 });

    const races = new Map<number, () => Promise<void> | void>([
        [
            Number(raceDirty),
            () => {
                writeFileSync(join(dirtyPath, "last-second.ignored"), "race data\n");
            },
        ],
        [
            Number(raceUnarchive),
            async () => {
                await app.commands.updateSession(raceUnarchive, owner(app), { archived: false });
            },
        ],
        [
            Number(raceShare),
            async () => {
                // Simulate another session's metadata moving into this worktree right before removal.
                const bystander = await newSession(app, repo);

                await app.harness.commit(async (tx) => {
                    (await tx.doc(SessionsDoc)).items[String(bystander)]!.cwd = sharePath;
                }, context);
            },
        ],
        [
            Number(raceDisable),
            () => {
                app.sessionCleanup.setAutoWorktreeCleanup(owner(app).id, { enabled: false });
            },
        ],
    ]);

    app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest(async (sessionId) => {
        await races.get(sessionId)?.();
    });

    try {
        const outcome = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        assert.ok(outcome !== null);
        assert.equal(outcome.removed.length, 0, "all four racing candidates must be skipped");
    } finally {
        app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest();
    }

    assert.equal(existsSync(dirtyPath), true, "dirty race kept worktree");
    assert.equal(existsSync(unarchivePath), true, "unarchive race kept worktree");
    assert.equal(existsSync(sharePath), true, "sharing race kept worktree");
    assert.equal(existsSync(disablePath), true, "disable race kept worktree");

    // Incomplete removal (DeletedDoc holding a worktree) also never gets removed by auto-cleanup.
    const deletedHeld = await createWorktreeSession("Deleted held");

    await archiveAndAge(deletedHeld, 45);
    const heldTree = app.sessionMeta(deletedHeld)!.worktree!;

    await app.harness.commit(async (tx) => {
        (await tx.doc(DeletedDoc)).items["99999"] = {
            cwd: heldTree.path,
            conversations: [99999],
            worktree: heldTree,
            by: owner(app).id,
            at: Date.now() - 45 * DAY_MS,
        };
    }, context);

    await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: true, idleDays: 30 });
    const heldPreview = await app.sessionCleanup.previewAutoWorktreeCleanup(owner(app).id, 30);

    assert.equal(
        heldPreview.eligible.some((item) => item.sessionId === Number(deletedHeld)),
        false,
        "incomplete removal record blocks auto-cleanup",
    );
    await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: false });

    // Clean up race test worktrees so subsequent tests run against a clean set.
    for (const id of [raceDirty, raceUnarchive, raceShare, raceDisable, deletedHeld]) {
        if (app.sessionMeta(id)?.worktree !== undefined) {
            await app.commands.removeWorktree(id, owner(app), true).catch(() => undefined);
        }

        if (app.sessionMeta(id)?.archived === true && app.sessionMeta(id)?.worktree !== undefined) {
            await app.commands.updateSession(id, owner(app), { archived: false });
        }
    }
});

test("hardened edge cases: chained worktree, active linked child, foreign branch, index.lock, symlinked .git, mid-sweep threshold raise, extension disable, and rootError", async () => {
    // 1. Chained worktree (child worktree made from parent worktree) blocks parent auto-cleanup.
    const parentId = await createWorktreeSession("Chained parent");
    const parentTree = app.sessionMeta(parentId)!.worktree!;
    const childId = await createWorktreeSession("Chained child", owner(app), parentTree.path);

    await archiveAndAge(parentId, 45);
    await archiveAndAge(childId, 5);

    // 2. Active linked child blocks archived lead auto-cleanup.
    const leadId = await createWorktreeSession("Archived lead");
    const activeWorker = await newSession(app, repo);

    await archiveAndAge(leadId, 45);
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(activeWorker)]!.linkedFrom = {
            id: Number(leadId),
        };
    }, context);

    // 3. Foreign non-pocket branch checked out in worktree.
    const foreignBranchId = await createWorktreeSession("Foreign branch");
    const foreignTree = app.sessionMeta(foreignBranchId)!.worktree!;

    gitIn(foreignTree.path, "checkout", "-q", "-b", "feature/manual-branch");
    await archiveAndAge(foreignBranchId, 45);

    // 4. Active git index.lock in worktree admin dir.
    const indexLockId = await createWorktreeSession("Index lock");
    const indexLockTree = app.sessionMeta(indexLockId)!.worktree!;
    const indexLockAdmin = gitIn(indexLockTree.path, "rev-parse", "--git-dir");
    const indexLockFile = join(indexLockAdmin, "index.lock");

    writeFileSync(indexLockFile, "locked\n");
    await archiveAndAge(indexLockId, 45);

    // 5. Symlinked `.git` pointer inside worktree fails closed.
    const symlinkGitId = await createWorktreeSession("Symlink dotgit");
    const symlinkGitTree = app.sessionMeta(symlinkGitId)!.worktree!;
    const realDotGitBackup = join(root, "dotgit-backup");
    const dotGitFile = join(symlinkGitTree.path, ".git");

    writeFileSync(
        realDotGitBackup,
        `gitdir: ${gitIn(symlinkGitTree.path, "rev-parse", "--git-dir")}\n`,
    );
    rmSync(dotGitFile, { force: true });
    symlinkSync(realDotGitBackup, dotGitFile);
    await archiveAndAge(symlinkGitId, 45);

    // 6. Active background task blocks auto-cleanup.
    const bgId = await createWorktreeSession("Active bg task");
    const bgTask = await app.background.start(bgId, {
        command: "sleep 30",
        requestedBy: owner(app).id,
    });

    await archiveAndAge(bgId, 45);

    // 7. Detached HEAD in inventory is protected (NOT eligible).
    const invDetachedId = await createWorktreeSession("Inventory detached");
    const invDetachedTree = app.sessionMeta(invDetachedId)!.worktree!;

    gitIn(invDetachedTree.path, "checkout", "--detach", "-q");
    await archiveAndAge(invDetachedId, 45);

    // 8. Candidate idle 20 days: eligible at 14 days, but raising threshold to 60 days mid-sweep aborts removal.
    const thresholdRaceId = await createWorktreeSession("Threshold race");
    const thresholdRaceTree = app.sessionMeta(thresholdRaceId)!.worktree!;

    await archiveAndAge(thresholdRaceId, 20);

    // Check inventory detached HEAD and symlinked .git are both protected.
    const inv = await app.sessionCleanup.worktreeInventory(owner(app).id);
    const invByPath = new Map(inv.folders.map((entry) => [entry.path, entry]));

    assert.equal(invByPath.get(invDetachedTree.path)!.eligibleForRemoval, false);
    assert.equal(invByPath.get(invDetachedTree.path)!.gitState, "detached");
    assert.equal(invByPath.get(symlinkGitTree.path)!.eligibleForRemoval, false);
    assert.equal(invByPath.get(symlinkGitTree.path)!.gitState, "unknown");

    // Check rootError fails closed without falsely marking live sessions as `missing`.
    const origRoot = app.managedStorage.root.bind(app.managedStorage);

    app.managedStorage.root = ((store) => {
        if (store === "worktrees") {
            throw new Error("Simulated unverified root");
        }

        return origRoot(store);
    }) as typeof app.managedStorage.root;

    try {
        const brokenInv = await app.sessionCleanup.worktreeInventory(owner(app).id);

        assert.ok(brokenInv.rootError !== undefined);
        assert.equal(
            brokenInv.folders.some((entry) => entry.gitState === "missing"),
            false,
            "rootError must not falsely classify existing sessions as missing",
        );
    } finally {
        app.managedStorage.root = origRoot;
    }

    // Enable auto-cleanup at 14 days, then raise threshold to 60 days inside beforeRevalidate hook.
    await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: true, idleDays: 14 });
    app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest((sessionId) => {
        if (sessionId === Number(thresholdRaceId)) {
            app.sessionCleanup.setAutoWorktreeCleanup(owner(app).id, { idleDays: 60 });
        }
    });

    let outcome;

    try {
        outcome = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");
    } finally {
        app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest();
    }

    assert.ok(outcome !== null);
    assert.equal(outcome.removed.length, 0, "all protected and threshold-raised worktrees stay");
    assert.equal(outcome.cancelled, true, "raising idleDays mid-sweep marks sweep cancelled");

    const skippedById = new Map(outcome.skipped.map((item) => [item.sessionId, item.reason]));

    assert.match(skippedById.get(Number(parentId))!, /created from this worktree/i);
    assert.match(skippedById.get(Number(leadId))!, /active linked session/i);
    assert.match(skippedById.get(Number(foreignBranchId))!, /Pocket branch/i);
    assert.match(skippedById.get(Number(indexLockId))!, /index\.lock/i);
    assert.match(skippedById.get(Number(symlinkGitId))!, /\.git metadata/i);
    assert.match(skippedById.get(Number(bgId))!, /background tasks/i);
    assert.equal(existsSync(thresholdRaceTree.path), true, "threshold-raised worktree stays");

    // Disabling session-cleanup extension immediately blocks sweeps; re-enabling restores them.
    await app.setExtensionEnabled(owner(app), "session-cleanup.ts", false);
    assert.equal(
        await app.sessionCleanup.runAutoWorktreeCleanup("scheduled"),
        null,
        "sweep refuses to run while session-cleanup extension is disabled",
    );
    await app.setExtensionEnabled(owner(app), "session-cleanup.ts", true);
    await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: false });

    // Clean up background task and synthetic lock/symlink fixtures so later tests start clean.
    await app.background.stop(bgId, bgTask.id).catch(() => undefined);
    rmSync(indexLockFile, { force: true });
    rmSync(dotGitFile, { force: true });

    for (const id of [
        childId,
        parentId,
        leadId,
        foreignBranchId,
        indexLockId,
        bgId,
        invDetachedId,
        thresholdRaceId,
    ]) {
        if (app.sessionMeta(id)?.worktree !== undefined) {
            await app.commands.removeWorktree(id, owner(app), true).catch(() => undefined);
        }
    }

    await app.commands.updateSession(symlinkGitId, owner(app), { archived: false });
});

test("ConfigStore.worktreeAutoCleanup fails closed on missing, invalid, or out-of-range config", async () => {
    const isolatedDir = join(root, "malformed-config-store");
    const store = new ConfigStore(isolatedDir);

    assert.deepEqual(store.worktreeAutoCleanup, { enabled: false, idleDays: 30 });

    // Valid custom disabled and enabled settings round-trip cleanly.
    store.worktreeAutoCleanup = { enabled: false, idleDays: 90 };
    assert.deepEqual(new ConfigStore(isolatedDir).worktreeAutoCleanup, {
        enabled: false,
        idleDays: 90,
    });

    store.worktreeAutoCleanup = { enabled: true, idleDays: 45 };
    assert.deepEqual(new ConfigStore(isolatedDir).worktreeAutoCleanup, {
        enabled: true,
        idleDays: 45,
    });

    // Setter rejects malformed or out-of-range values instead of silently clamping or shortening retention.
    for (const bad of [
        { enabled: true, idleDays: 0 },
        { enabled: true, idleDays: 6 },
        { enabled: true, idleDays: 366 },
        { enabled: true, idleDays: 900 },
        { enabled: true, idleDays: 14.5 },
        { enabled: true, idleDays: Number.NaN },
        { enabled: true, idleDays: Number.POSITIVE_INFINITY },
        { enabled: "true" as unknown as boolean, idleDays: 30 },
    ]) {
        assert.throws(
            () => {
                store.worktreeAutoCleanup = bad;
            },
            RangeError,
            `setter must reject ${JSON.stringify(bad)}`,
        );
    }

    // Malformed on-disk config.json entries MUST disable auto-cleanup (never keep enabled: true with fallback 30d).
    const writeRawAutoCleanup = (value: unknown) => {
        const raw = JSON.parse(readFileSync(store.file, "utf8")) as Record<string, unknown>;

        raw.worktreeAutoCleanup = value;
        writeFileSync(store.file, JSON.stringify(raw, null, 2) + "\n");
    };

    for (const [label, malformed] of [
        ["enabled with missing idleDays", { enabled: true }],
        ["enabled with null idleDays", { enabled: true, idleDays: null }],
        ["enabled with string idleDays", { enabled: true, idleDays: "60" }],
        ["enabled with float idleDays", { enabled: true, idleDays: 14.5 }],
        ["enabled with zero idleDays", { enabled: true, idleDays: 0 }],
        ["enabled with below-min idleDays", { enabled: true, idleDays: 6 }],
        ["enabled with above-max idleDays (366)", { enabled: true, idleDays: 366 }],
        ["enabled with large idleDays (900)", { enabled: true, idleDays: 900 }],
        ["non-boolean enabled", { enabled: "true", idleDays: 30 }],
        ["missing enabled", { idleDays: 30 }],
        ["disabled with invalid idleDays", { enabled: false, idleDays: 900 }],
        ["null value", null],
        ["array value", []],
        ["primitive value", "on"],
    ] as const) {
        writeRawAutoCleanup(malformed);
        const reloaded = new ConfigStore(isolatedDir);

        assert.deepEqual(
            reloaded.worktreeAutoCleanup,
            { enabled: false, idleDays: 30 },
            `malformed config (${label}) must fail closed to disabled`,
        );
    }

    // End-to-end: an app restarted with enabled: true and out-of-range idleDays (900) refuses to delete eligible worktrees
    // and updating idleDays alone cannot accidentally opt in.
    const safeSession = await createWorktreeSession("Malformed config guard");

    await archiveAndAge(safeSession, 45);
    const safeTree = app.sessionMeta(safeSession)!.worktree!;

    await stop();
    const rawAppConfig = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8")) as Record<
        string,
        unknown
    >;

    rawAppConfig.worktreeAutoCleanup = { enabled: true, idleDays: 900 };
    writeFileSync(join(dataDir, "config.json"), JSON.stringify(rawAppConfig, null, 2) + "\n");
    await start();

    assert.deepEqual(app.config.worktreeAutoCleanup, { enabled: false, idleDays: 30 });
    assert.equal(await app.sessionCleanup.runAutoWorktreeCleanup("scheduled"), null);
    assert.equal(existsSync(safeTree.path), true, "malformed config must never delete worktrees");

    const updated = app.sessionCleanup.setAutoWorktreeCleanup(owner(app).id, { idleDays: 60 });

    assert.equal(updated.config.enabled, false, "updating idleDays alone must not opt in");
    assert.equal(updated.config.idleDays, 60);
    assert.equal(await app.sessionCleanup.runAutoWorktreeCleanup("scheduled"), null);

    await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: false, idleDays: 30 });
    await app.commands.removeWorktree(safeSession, owner(app), true);
});

test("queued removal: final async revalidation runs inside per-repo lock so late ignored files and HEAD changes survive", async () => {
    async function runQueuedRace(
        label: string,
        mutateWhileQueued: (worktreePath: string) => void,
    ): Promise<{
        outcome: NonNullable<Awaited<ReturnType<typeof app.sessionCleanup.runAutoWorktreeCleanup>>>;
        blockerPath: string;
        victimId: ConversationId;
        victimPath: string;
        revalidatedWhileLocked: boolean;
        revalidatedAfterRelease: boolean;
    }> {
        // Active (unarchived) blocker session so auto-cleanup ignores it; manual removal holds the repo lock.
        const blockerId = await createWorktreeSession(`Lock blocker (${label})`);
        const victimId = await createWorktreeSession(`Queued victim (${label})`);

        await archiveAndAge(victimId, 45);
        const blockerTree = app.sessionMeta(blockerId)!.worktree!;
        const victimTree = app.sessionMeta(victimId)!.worktree!;

        let signalBlockerInLock!: () => void;
        const blockerInLock = new Promise<void>((resolve) => {
            signalBlockerInLock = resolve;
        });
        let releaseBlocker!: () => void;
        const holdBlocker = new Promise<void>((resolve) => {
            releaseBlocker = resolve;
        });
        let signalVictimPastSourceFolders!: () => void;
        const victimPastSourceFolders = new Promise<void>((resolve) => {
            signalVictimPastSourceFolders = resolve;
        });

        let blockerHoldingLock = false;
        let toplevelCallsDuringHold = 0;
        let revalidatedWhileLocked = false;
        let revalidatedAfterRelease = false;

        setWorktreeGitForTest(async (cwd, args, options) => {
            if (args[0] === "worktree" && args[1] === "remove" && args.includes(blockerTree.path)) {
                blockerHoldingLock = true;
                signalBlockerInLock();
                await holdBlocker;
                blockerHoldingLock = false;
            }

            const result = await runGit(cwd, args, options);

            // `sourceFolders(victimTree)` invokes `repositoryOf` (`rev-parse --show-toplevel`) twice while
            // `victimTree` is in `whileRemoving`, immediately before entering `removeWorktree` -> `withRepoLock`.
            if (
                blockerHoldingLock &&
                args[0] === "rev-parse" &&
                args[1] === "--show-toplevel" &&
                app.commands.isWorktreeInFlight(victimTree) === "removing"
            ) {
                toplevelCallsDuringHold++;

                if (toplevelCallsDuringHold >= 2) {
                    signalVictimPastSourceFolders();
                }
            }

            return result;
        });

        app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest((sessionId) => {
            if (sessionId !== Number(victimId)) {
                return;
            }

            if (blockerHoldingLock) {
                revalidatedWhileLocked = true;
            } else {
                revalidatedAfterRelease = true;
            }
        });

        await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: true, idleDays: 30 });

        try {
            const blockerRemoval = app.commands.removeWorktree(blockerId, owner(app), false);

            await blockerInLock;

            const sweepPromise = app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

            await victimPastSourceFolders;
            // Allow `sourceFolders` -> pre-lock `check` -> `withRepoLock` waiter enqueue to settle.
            await new Promise((resolve) => setImmediate(resolve));

            assert.equal(
                revalidatedWhileLocked,
                false,
                `[${label}] beforeRemove must wait for per-repo lock rather than running before it`,
            );

            // Mutate victim worktree AFTER initial evaluation & sourceFolders, WHILE queued on `withRepoLock`.
            mutateWhileQueued(victimTree.path);

            releaseBlocker();

            const [, outcome] = await Promise.all([blockerRemoval, sweepPromise]);

            assert.ok(outcome !== null);

            return {
                outcome,
                blockerPath: blockerTree.path,
                victimId,
                victimPath: victimTree.path,
                revalidatedWhileLocked,
                revalidatedAfterRelease,
            };
        } finally {
            releaseBlocker();
            setWorktreeGitForTest();
            app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest();
            await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: false });
        }
    }

    // Case 1: Late gitignored file appears while queued on the per-repo lock (non-force git worktree remove would delete it!).
    const ignoredRun = await runQueuedRace("late-ignored", (worktreePath) => {
        writeFileSync(join(worktreePath, "late-queued.ignored"), "survive queued lock wait\n");
    });

    assert.equal(
        existsSync(ignoredRun.blockerPath),
        false,
        "manual blocker removal still succeeded",
    );
    assert.equal(ignoredRun.revalidatedWhileLocked, false);
    assert.equal(ignoredRun.revalidatedAfterRelease, true);
    assert.equal(ignoredRun.outcome.removed.length, 0);
    assert.equal(
        existsSync(ignoredRun.victimPath),
        true,
        "queued worktree with late ignored file must survive",
    );
    assert.equal(
        readFileSync(join(ignoredRun.victimPath, "late-queued.ignored"), "utf8"),
        "survive queued lock wait\n",
        "late gitignored content must survive intact",
    );
    assert.match(
        ignoredRun.outcome.skipped.find((item) => item.sessionId === Number(ignoredRun.victimId))!
            .reason,
        /ignored files/i,
    );

    await app.commands.removeWorktree(ignoredRun.victimId, owner(app), true);

    // Case 2: HEAD detaches while queued on the per-repo lock.
    const headRun = await runQueuedRace("late-head-detach", (worktreePath) => {
        gitIn(worktreePath, "checkout", "--detach", "-q");
    });

    assert.equal(existsSync(headRun.blockerPath), false, "manual blocker removal still succeeded");
    assert.equal(headRun.revalidatedWhileLocked, false);
    assert.equal(headRun.revalidatedAfterRelease, true);
    assert.equal(headRun.outcome.removed.length, 0);
    assert.equal(
        existsSync(headRun.victimPath),
        true,
        "queued worktree with detached HEAD must survive",
    );
    assert.match(
        headRun.outcome.skipped.find((item) => item.sessionId === Number(headRun.victimId))!.reason,
        /Pocket branch/i,
    );

    await app.commands.removeWorktree(headRun.victimId, owner(app), true);
});

test("ended background task with live left processes blocks preview, sweep, and final in-lock recheck", async () => {
    const endedLeftId = await createWorktreeSession("Ended task with live left");
    const lateLeftRaceId = await createWorktreeSession("Late left process race");

    await archiveAndAge(endedLeftId, 45);
    await archiveAndAge(lateLeftRaceId, 45);

    const endedLeftTree = app.sessionMeta(endedLeftId)!.worktree!;
    const lateLeftTree = app.sessionMeta(lateLeftRaceId)!.worktree!;

    const makeEndedWithLeft = (id: string, cwd: string): BackgroundView => ({
        id,
        command: "setsid sleep 300 &",
        cwd,
        pid: 0,
        startedAt: Date.now() - 46 * DAY_MS,
        endedAt: Date.now() - 46 * DAY_MS + 100,
        status: "exited",
        code: 0,
        left: [process.pid],
        notify: false,
        taskId: 1 as unknown as TaskId,
        read: 0,
    });

    const origList = app.background.list.bind(app.background);
    let lateLeftLive = false;
    let endedLeftLive = true;

    app.background.list = (async (conversationId: ConversationId) => {
        if (Number(conversationId) === Number(endedLeftId)) {
            return endedLeftLive ? [makeEndedWithLeft("ended-left", endedLeftTree.path)] : [];
        }

        if (Number(conversationId) === Number(lateLeftRaceId)) {
            return lateLeftLive ? [makeEndedWithLeft("late-left", lateLeftTree.path)] : [];
        }

        return origList(conversationId);
    }) as typeof app.background.list;

    try {
        // Preview excludes endedLeftId (ended task with live left) while lateLeftRaceId initially qualifies.
        const preview = await app.sessionCleanup.previewAutoWorktreeCleanup(owner(app).id, 30);

        assert.equal(
            preview.eligible.some((item) => item.sessionId === Number(endedLeftId)),
            false,
            "preview must protect worktree of ended background task with live left processes",
        );
        assert.match(
            preview.skipped.find((item) => item.sessionId === Number(endedLeftId))!.reason,
            /background tasks/i,
        );
        assert.equal(
            preview.eligible.some((item) => item.sessionId === Number(lateLeftRaceId)),
            true,
        );

        // Sweep rejects endedLeftId on initial check AND aborts lateLeftRaceId during final in-lock recheck.
        await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: true, idleDays: 30 });
        app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest((sessionId) => {
            if (sessionId === Number(lateLeftRaceId)) {
                lateLeftLive = true;
            }
        });

        const outcome = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        assert.ok(outcome !== null);
        assert.equal(
            outcome.removed.length,
            0,
            "neither worktree with live left processes may be removed",
        );
        assert.equal(existsSync(endedLeftTree.path), true);
        assert.equal(existsSync(lateLeftTree.path), true);

        const skippedById = new Map(outcome.skipped.map((item) => [item.sessionId, item.reason]));

        assert.match(skippedById.get(Number(endedLeftId))!, /background tasks/i);
        assert.match(skippedById.get(Number(lateLeftRaceId))!, /background tasks/i);

        // Once left clears (no live processes remain), preview sees it as eligible again.
        endedLeftLive = false;
        const afterClear = await app.sessionCleanup.previewAutoWorktreeCleanup(owner(app).id, 30);

        assert.equal(
            afterClear.eligible.some((item) => item.sessionId === Number(endedLeftId)),
            true,
        );
    } finally {
        app.background.list = origList;
        app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest();
        await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: false });
        await app.commands.removeWorktree(endedLeftId, owner(app), true).catch(() => undefined);
        await app.commands.removeWorktree(lateLeftRaceId, owner(app), true).catch(() => undefined);
    }

    // Real /proc integration check on Linux with guaranteed daemon termination (zero leftover processes).
    if (existsSync("/proc/self/stat")) {
        const realLeftId = await createWorktreeSession("Real ended daemon left");
        const realLeftTree = app.sessionMeta(realLeftId)!.worktree!;
        const pidFile = join(root, "real-left-daemon.pid");
        let daemonPid: number | undefined;

        const isAlive = (pid: number): boolean => {
            try {
                process.kill(pid, 0);

                return true;
            } catch {
                return false;
            }
        };

        const task = await app.background.start(realLeftId, {
            requestedBy: owner(app).id,
            notify: false,
            command: `setsid sleep 300 > /dev/null 2>&1 < /dev/null & echo $! > ${JSON.stringify(pidFile)}`,
        });

        try {
            await until(
                () => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "",
                "left daemon pid written",
            );
            daemonPid = Number(readFileSync(pidFile, "utf8").trim());
            await until(async () => {
                const list = await app.background.list(realLeftId);
                const found = list.find((item) => item.id === task.id);

                return found?.status === "exited" && (found.left?.includes(daemonPid!) ?? false);
            }, "background task exited with live left daemon");

            await archiveAndAge(realLeftId, 45);

            const realPreview = await app.sessionCleanup.previewAutoWorktreeCleanup(
                owner(app).id,
                30,
            );

            assert.equal(
                realPreview.eligible.some((item) => item.sessionId === Number(realLeftId)),
                false,
                "real exited task with live left daemon must be excluded from preview",
            );
            assert.match(
                realPreview.skipped.find((item) => item.sessionId === Number(realLeftId))!.reason,
                /background tasks/i,
            );

            await call("/api/x/session-cleanup/auto-cleanup-config", {
                enabled: true,
                idleDays: 30,
            });
            const realOutcome = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

            assert.ok(realOutcome !== null);
            assert.equal(realOutcome.removed.length, 0);
            assert.equal(existsSync(realLeftTree.path), true);
            assert.match(
                realOutcome.skipped.find((item) => item.sessionId === Number(realLeftId))!.reason,
                /background tasks/i,
            );
        } finally {
            await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: false });
            await app.background.stop(realLeftId, task.id).catch(() => undefined);

            if (daemonPid !== undefined && isAlive(daemonPid)) {
                try {
                    process.kill(daemonPid, "SIGKILL");
                } catch {
                    // Already gone.
                }
            }

            if (daemonPid !== undefined) {
                await until(() => !isAlive(daemonPid!), "left daemon process terminated");
                assert.equal(isAlive(daemonPid), false, "no leftover daemon process");
            }

            rmSync(pidFile, { force: true });
            await app.commands.removeWorktree(realLeftId, owner(app), true).catch(() => undefined);
        }
    }
});

async function clearArchivedWorktrees(): Promise<void> {
    for (const session of app.sessions()) {
        const id = session.id as unknown as ConversationId;
        const meta = app.sessionMeta(id);

        if (meta?.archived === true && meta.worktree !== undefined) {
            await app.commands.removeWorktree(id, owner(app), true).catch(() => undefined);

            if (app.sessionMeta(id)?.worktree !== undefined) {
                await app.commands.updateSession(id, owner(app), { archived: false });
            }
        }
    }
}

test("evaluation budget counts protected entries, reports truncated previews, and advances sweep cursor without starvation", async () => {
    await clearArchivedWorktrees();

    const p1 = await createWorktreeSession("Protected prefix 1");
    const p2 = await createWorktreeSession("Protected prefix 2");
    const p3 = await createWorktreeSession("Protected prefix 3");
    const e1 = await createWorktreeSession("Eligible tail 1");
    const e2 = await createWorktreeSession("Eligible tail 2");

    // Strictly ordered ages (oldest first): P1, P2, P3 (protected) followed by E1, E2 (clean eligible).
    await archiveAndAge(p1, 60);
    await archiveAndAge(p2, 58);
    await archiveAndAge(p3, 56);
    await archiveAndAge(e1, 54);
    await archiveAndAge(e2, 52);

    const p1Tree = app.sessionMeta(p1)!.worktree!;
    const p2Tree = app.sessionMeta(p2)!.worktree!;
    const p3Tree = app.sessionMeta(p3)!.worktree!;
    const e1Tree = app.sessionMeta(e1)!.worktree!;
    const e2Tree = app.sessionMeta(e2)!.worktree!;

    writeFileSync(join(p1Tree.path, "dirty.txt"), "keep 1\n");
    writeFileSync(join(p2Tree.path, "dirty.txt"), "keep 2\n");
    writeFileSync(join(p3Tree.path, "dirty.txt"), "keep 3\n");

    app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest({
        maxEvaluations: 2,
        maxRunMs: 60_000,
    });

    try {
        // Preview counts protected entries against the 2-candidate budget and reports truncation honestly.
        const previewRes = await call("/api/x/session-cleanup/auto-cleanup-preview", {
            idleDays: 30,
        });

        assert.equal(previewRes.status, 200);
        const preview = previewRes.data.preview;

        assert.equal(preview.evaluatedCount, 2);
        assert.equal(preview.totalCandidates, 5);
        assert.equal(preview.truncated, true);
        assert.equal(preview.timedOut, false);
        assert.equal(preview.eligible.length, 0);
        assert.equal(preview.skippedTotal, 2);

        // Enable auto-cleanup and run 3 recurring sweeps with cap=2: protected prefix never starves E1 or E2.
        await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: true, idleDays: 30 });

        const run1 = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        assert.ok(run1 !== null);
        assert.equal(run1.evaluatedCount, 2);
        assert.equal(run1.totalCandidates, 5);
        assert.equal(run1.truncated, true);
        assert.equal(run1.timedOut, undefined);
        assert.equal(run1.removed.length, 0);
        assert.equal(run1.skippedTotal, 2);
        assert.equal(run1.nextCursor?.sessionId, Number(p2));

        const run2 = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        assert.ok(run2 !== null);
        assert.equal(run2.evaluatedCount, 2);
        assert.equal(run2.totalCandidates, 5);
        assert.equal(run2.truncated, true);
        assert.deepEqual(
            run2.removed.map((item) => item.sessionId),
            [Number(e1)],
        );
        assert.equal(
            existsSync(e1Tree.path),
            false,
            "sweep 2 reached and removed E1 behind protected prefix",
        );
        assert.equal(existsSync(e2Tree.path), true);

        const run3 = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        assert.ok(run3 !== null);
        assert.equal(run3.evaluatedCount, 2);
        assert.equal(run3.totalCandidates, 4);
        assert.equal(run3.truncated, true);
        assert.deepEqual(
            run3.removed.map((item) => item.sessionId),
            [Number(e2)],
        );
        assert.equal(
            existsSync(e2Tree.path),
            false,
            "sweep 3 reached and removed E2 behind protected prefix",
        );

        // All 3 protected worktrees stay untouched.
        assert.equal(existsSync(p1Tree.path), true);
        assert.equal(existsSync(p2Tree.path), true);
        assert.equal(existsSync(p3Tree.path), true);
    } finally {
        app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest();
        await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: false });

        for (const id of [p1, p2, p3, e1, e2]) {
            if (app.sessionMeta(id)?.worktree !== undefined) {
                await app.commands.removeWorktree(id, owner(app), true).catch(() => undefined);
            }
        }
    }
});

test("shared deadline budget prevents removal after expiry, lets started removals finish safely, and reports timedOut honestly", async () => {
    await clearArchivedWorktrees();

    // 1. Budget expires right before final revalidation -> removal is prevented, worktree survives, timedOut reported.
    const preventId = await createWorktreeSession("Budget prevents removal");

    await archiveAndAge(preventId, 45);
    const preventTree = app.sessionMeta(preventId)!.worktree!;

    let virtualNow = Date.now();

    app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest({
        maxEvaluations: 50,
        maxRunMs: 1_000,
        clock: () => virtualNow,
    });
    await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: true, idleDays: 30 });
    app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest((sessionId) => {
        if (sessionId === Number(preventId)) {
            virtualNow += 5_000;
        }
    });

    try {
        const prevented = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        assert.ok(prevented !== null);
        assert.equal(prevented.removed.length, 0);
        assert.equal(prevented.timedOut, true);
        assert.equal(prevented.truncated, true);
        assert.equal(prevented.cancelled, undefined);
        assert.equal(
            existsSync(preventTree.path),
            true,
            "worktree must not be removed after budget expires",
        );

        // 2. Preview with expired budget (maxRunMs: 0) stops immediately without evaluating any candidates.
        app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest({
            maxEvaluations: 50,
            maxRunMs: 0,
            clock: () => virtualNow,
        });
        const timedOutPreview = await app.sessionCleanup.previewAutoWorktreeCleanup(
            owner(app).id,
            30,
        );

        assert.equal(timedOutPreview.evaluatedCount, 0);
        assert.ok(timedOutPreview.totalCandidates >= 1);
        assert.equal(timedOutPreview.truncated, true);
        assert.equal(timedOutPreview.timedOut, true);
        assert.equal(timedOutPreview.eligible.length, 0);

        // 2b. Budget expiring mid-evaluation (via virtual clock, zero real wait) aborts read-only inspection promptly
        // without recording a false skip or continuing to subsequent candidates.
        const origBgList = app.background.list.bind(app.background);

        virtualNow = Date.now();
        app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest({
            maxEvaluations: 50,
            maxRunMs: 1_000,
            clock: () => virtualNow,
        });
        app.background.list = (async (conversationId: ConversationId) => {
            if (Number(conversationId) === Number(preventId)) {
                virtualNow += 5_000;
            }

            return origBgList(conversationId);
        }) as typeof app.background.list;

        try {
            const midTimeoutPreview = await app.sessionCleanup.previewAutoWorktreeCleanup(
                owner(app).id,
                30,
            );

            assert.equal(midTimeoutPreview.evaluatedCount, 0);
            assert.equal(
                midTimeoutPreview.skippedTotal,
                0,
                "timed-out evaluation must not record a false skip",
            );
            assert.equal(midTimeoutPreview.truncated, true);
            assert.equal(midTimeoutPreview.timedOut, true);
        } finally {
            app.background.list = origBgList;
        }
    } finally {
        app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest();
        app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest();
        await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: false });
        await app.commands.removeWorktree(preventId, owner(app), true).catch(() => undefined);
    }

    // 3. Budget expires AFTER git worktree remove has already started for candidate 1:
    //    candidate 1 finishes cleanly and safely, candidate 2 is NOT removed.
    const startedId = await createWorktreeSession("Started before budget expiry");
    const afterExpiryId = await createWorktreeSession("Queued after budget expiry");

    await archiveAndAge(startedId, 60);
    await archiveAndAge(afterExpiryId, 55);
    const startedTree = app.sessionMeta(startedId)!.worktree!;
    const afterExpiryTree = app.sessionMeta(afterExpiryId)!.worktree!;

    virtualNow = Date.now();
    app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest({
        maxEvaluations: 50,
        maxRunMs: 1_000,
        clock: () => virtualNow,
    });
    await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: true, idleDays: 30 });

    setWorktreeGitForTest(async (cwd, args, options) => {
        if (args[0] === "worktree" && args[1] === "remove" && args.includes(startedTree.path)) {
            virtualNow += 5_000;
        }

        return runGit(cwd, args, options);
    });

    try {
        const outcome = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        assert.ok(outcome !== null);
        assert.deepEqual(
            outcome.removed.map((item) => item.sessionId),
            [Number(startedId)],
            "already-started removal must complete safely",
        );
        assert.equal(existsSync(startedTree.path), false);
        assert.equal(app.sessionMeta(startedId)?.worktree, undefined);
        assert.equal(
            existsSync(afterExpiryTree.path),
            true,
            "second candidate must not be removed after budget expired",
        );
        assert.equal(outcome.timedOut, true);
        assert.equal(outcome.truncated, true);
        assert.equal(outcome.evaluatedCount, 1);
        assert.equal(outcome.totalCandidates, 2);
    } finally {
        setWorktreeGitForTest();
        app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest();
        await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: false });
        await app.commands.removeWorktree(afterExpiryId, owner(app), true).catch(() => undefined);
    }
});

test("repeated sweeps advance past a timed-out candidate without starvation, preserve pre-candidate expiry, and wrap around to retry it", async () => {
    await clearArchivedWorktrees();
    await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: true, idleDays: 30 });
    await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

    const slowInspectId = await createWorktreeSession("Slow inspect first");
    const eligibleId = await createWorktreeSession("Eligible behind slow");
    const slowRecheckId = await createWorktreeSession("Slow recheck last");

    // Strictly ordered ages (oldest first): slowInspectId -> eligibleId -> slowRecheckId.
    await archiveAndAge(slowInspectId, 70);
    await archiveAndAge(eligibleId, 65);
    await archiveAndAge(slowRecheckId, 60);

    const slowInspectTree = app.sessionMeta(slowInspectId)!.worktree!;
    const eligibleTree = app.sessionMeta(eligibleId)!.worktree!;
    const slowRecheckTree = app.sessionMeta(slowRecheckId)!.worktree!;

    const origBgList = app.background.list.bind(app.background);
    let virtualNow = Date.now();
    let slowInspectTimesOut = true;
    let slowRecheckTimesOut = false;

    app.background.list = (async (conversationId: ConversationId) => {
        if (slowInspectTimesOut && Number(conversationId) === Number(slowInspectId)) {
            virtualNow += 5_000;
        }

        return origBgList(conversationId);
    }) as typeof app.background.list;

    app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest((sessionId) => {
        if (slowRecheckTimesOut && sessionId === Number(slowRecheckId)) {
            virtualNow += 5_000;
        }
    });

    try {
        // Sweep 1: slowInspectId consumes the full time budget during initial inspection.
        // Its folder survives and nextCursor advances past it instead of retrying it first forever.
        app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest({
            maxEvaluations: 50,
            maxRunMs: 1_000,
            clock: () => virtualNow,
        });
        const run1 = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        assert.ok(run1 !== null);
        assert.equal(run1.removed.length, 0);
        assert.equal(run1.skippedTotal, 0);
        assert.equal(run1.evaluatedCount, 0);
        assert.equal(run1.totalCandidates, 3);
        assert.equal(run1.timedOut, true);
        assert.equal(run1.truncated, true);
        assert.equal(run1.cancelled, undefined);
        assert.equal(run1.nextCursor?.sessionId, Number(slowInspectId));
        assert.equal(existsSync(slowInspectTree.path), true);
        assert.equal(existsSync(eligibleTree.path), true);
        assert.equal(existsSync(slowRecheckTree.path), true);

        // Pre-candidate expiry (maxRunMs: 0) must NOT advance the cursor past unstarted eligibleId.
        app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest({
            maxEvaluations: 50,
            maxRunMs: 0,
            clock: () => virtualNow,
        });
        const preExpired = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        assert.ok(preExpired !== null);
        assert.equal(preExpired.removed.length, 0);
        assert.equal(preExpired.evaluatedCount, 0);
        assert.equal(preExpired.timedOut, true);
        assert.equal(preExpired.truncated, true);
        assert.equal(preExpired.nextCursor?.sessionId, Number(slowInspectId));

        // Sweep 2: resumes at eligibleId (removing it), then slowRecheckId times out during in-lock recheck.
        // slowRecheckId survives and nextCursor advances to it so wraparound retries slowInspectId next.
        slowInspectTimesOut = false;
        slowRecheckTimesOut = true;
        app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest({
            maxEvaluations: 50,
            maxRunMs: 1_000,
            clock: () => virtualNow,
        });
        const run2 = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        assert.ok(run2 !== null);
        assert.deepEqual(
            run2.removed.map((item) => item.sessionId),
            [Number(eligibleId)],
            "later eligible candidate must be reached on the next sweep",
        );
        assert.equal(run2.skippedTotal, 0);
        assert.equal(run2.evaluatedCount, 2);
        assert.equal(run2.totalCandidates, 3);
        assert.equal(run2.timedOut, true);
        assert.equal(run2.truncated, true);
        assert.equal(run2.cancelled, undefined);
        assert.equal(run2.nextCursor?.sessionId, Number(slowRecheckId));
        assert.equal(existsSync(eligibleTree.path), false);
        assert.equal(existsSync(slowInspectTree.path), true);
        assert.equal(existsSync(slowRecheckTree.path), true);

        // Sweep 3: wraps around past the newest cursor to retry slowInspectId, then retries slowRecheckId.
        slowRecheckTimesOut = false;
        app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest({
            maxEvaluations: 50,
            maxRunMs: 1_000,
            clock: () => virtualNow,
        });
        const run3 = await app.sessionCleanup.runAutoWorktreeCleanup("scheduled");

        assert.ok(run3 !== null);
        assert.deepEqual(
            run3.removed.map((item) => item.sessionId),
            [Number(slowInspectId), Number(slowRecheckId)],
            "previously timed-out worktrees must be retried in wraparound order",
        );
        assert.equal(run3.skippedTotal, 0);
        assert.equal(run3.evaluatedCount, 2);
        assert.equal(run3.totalCandidates, 2);
        assert.equal(run3.timedOut, undefined);
        assert.equal(run3.truncated, undefined);
        assert.equal(run3.nextCursor, undefined);
        assert.equal(existsSync(slowInspectTree.path), false);
        assert.equal(existsSync(slowRecheckTree.path), false);
    } finally {
        app.background.list = origBgList;
        app.sessionCleanup.autoWorktreeCleanup.setBeforeRevalidateHookForTest();
        app.sessionCleanup.autoWorktreeCleanup.setBudgetForTest();
        await call("/api/x/session-cleanup/auto-cleanup-config", { enabled: false });

        for (const id of [slowInspectId, eligibleId, slowRecheckId]) {
            if (app.sessionMeta(id)?.worktree !== undefined) {
                await app.commands.removeWorktree(id, owner(app), true).catch(() => undefined);
            }
        }
    }
});
