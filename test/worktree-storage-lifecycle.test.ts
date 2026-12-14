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
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { DeletedDoc, SessionsDoc } from "../src/server/docs.ts";
import { filePolicy } from "../src/server/file-policy.ts";
import { ManagedStorage } from "../src/server/managed-storage.ts";
import {
    externalWorktreeRootName,
    pendingWorktreeStem,
    previewWorktreePlacement,
    WORKTREE_ROOT_MARKER,
    WORKTREE_ROOT_REGISTRY,
} from "../src/server/worktree-storage.ts";
import { context, openApp, owner, scriptedModel } from "./helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function makeTempDir(t: TestContext, base: string, prefix: string): string {
    const dir = realpathSync.native(mkdtempSync(join(base, prefix)));

    t.after(() => rmSync(dir, { recursive: true, force: true }));

    return dir;
}

function separateDeviceParent(): string {
    const primary = realpathSync.native(tmpdir());
    const primaryDev = lstatSync(primary, { bigint: true }).dev;

    for (const candidate of ["/var/tmp", "/tmp"]) {
        if (existsSync(candidate)) {
            const real = realpathSync.native(candidate);

            if (lstatSync(real, { bigint: true }).dev !== primaryDev) {
                return real;
            }
        }
    }

    return primary;
}

function initRepo(dir: string): string {
    mkdirSync(join(dir, "sub"), { recursive: true });
    gitIn(dir, "init", "-q");
    gitIn(dir, "config", "core.autocrlf", "false");
    gitIn(dir, "config", "user.email", "test@example.com");
    gitIn(dir, "config", "user.name", "Tester");
    writeFileSync(join(dir, "sub", "app.ts"), "export const v = 1;\n");
    writeFileSync(join(dir, ".gitignore"), "cache.ignored\n");
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-qm", "init");

    return realpathSync.native(dir);
}

test("ManagedStorage registers external roots, isolates v1/v2 proofs, defers missing roots, and protects unreadable registry", (t) => {
    const profileBase = makeTempDir(t, tmpdir(), "pp-ms-prof-");
    const extParent = makeTempDir(t, separateDeviceParent(), "pp-ms-ext-");
    const dataDir = join(profileBase, "data");

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const storage = new ManagedStorage(dataDir);
    const rootPath = join(extParent, externalWorktreeRootName(storage.canonicalDataDir));

    // Non-owner cannot initialize a new external root.
    assert.throws(
        () =>
            storage.ensureExternalWorktreeRoot({
                rootPath,
                kind: "project-volume",
                allowCreate: false,
            }),
        /Only the owner/,
    );
    assert.equal(existsSync(rootPath), false);

    // Register external root and pin a worktree child.
    assert.equal(
        storage.ensureExternalWorktreeRoot({ rootPath, kind: "project-volume" }),
        rootPath,
    );
    assert.equal(existsSync(join(rootPath, WORKTREE_ROOT_MARKER)), true);
    const child = join(rootPath, "wt-a");

    mkdirSync(child, { mode: 0o700 });
    storage.recordWorktree(child);
    assert.equal(storage.worktreeFolder(child), child);

    // v2 proof survives restart and cannot cross-authorize built-in root or vice versa.
    const v2Proof = storage.captureWorktree(child);

    assert.equal(v2Proof.state, "verified");
    assert.equal(v2Proof.version, 2);

    const v1Proof = storage.captureWorktree(join(dataDir, "worktrees", "wt-a"));

    assert.equal(v1Proof.state, "absent");
    assert.equal(v1Proof.version, 1);

    const restarted = new ManagedStorage(dataDir);

    assert.equal(restarted.verifiedWorktreeFolder(child, v2Proof), child);
    assert.throws(() => restarted.verifiedWorktreeFolder(child, v1Proof), /expected/);
    assert.throws(
        () => restarted.verifiedWorktreeFolder(join(dataDir, "worktrees", "wt-a"), v2Proof),
        /expected/,
    );

    // Offline / unavailable external root does not crash startup and is never recreated under old identity.
    const parked = `${rootPath}.offline`;

    renameSync(rootPath, parked);
    const offline = new ManagedStorage(dataDir);
    const extStatus = offline.worktreeRoots().find((r) => r.path === rootPath);

    assert.equal(extStatus?.state, "unavailable");
    assert.throws(() => offline.worktreeFolder(child), /unavailable|offline|expected/i);
    assert.throws(
        () => offline.ensureExternalWorktreeRoot({ rootPath, kind: "project-volume" }),
        /not present|unavailable|changed/i,
    );

    // Replaced root directory at the same path is untrusted.
    mkdirSync(rootPath, { mode: 0o700 });
    const replaced = new ManagedStorage(dataDir);

    assert.equal(replaced.worktreeRoots().find((r) => r.path === rootPath)?.state, "untrusted");
    assert.throws(() => replaced.verifiedWorktreeFolder(child, v2Proof), /expected/);
    rmSync(rootPath, { recursive: true, force: true });

    // Restoring original root restores verification cleanly.
    renameSync(parked, rootPath);
    const restored = new ManagedStorage(dataDir);

    assert.equal(restored.verifiedWorktreeFolder(child, v2Proof), child);

    // Unreadable registry is never overwritten when asked to create another root.
    writeFileSync(join(dataDir, WORKTREE_ROOT_REGISTRY), "{corrupt", { mode: 0o600 });
    const brokenReg = new ManagedStorage(dataDir);
    const secondParent = makeTempDir(t, extParent, "pp-ms-ext2-");

    assert.throws(
        () =>
            brokenReg.ensureExternalWorktreeRoot({
                rootPath: join(secondParent, externalWorktreeRootName(brokenReg.canonicalDataDir)),
                kind: "override",
            }),
        /refusing to overwrite/i,
    );
});

test("multi-root lifecycle: inventory, duplicate-basename pending/recovery, offline deferral, and manual vs auto cleanup policies", async (t) => {
    const profileBase = makeTempDir(t, tmpdir(), "pp-lc-prof-");
    const projectBase = makeTempDir(t, separateDeviceParent(), "pp-lc-proj-");
    const dataDir = join(profileBase, "data");
    const repo = initRepo(join(projectBase, "repo"));
    const head = gitIn(repo, "rev-parse", "HEAD");
    const commonDir = realpathSync.native(join(repo, ".git"));

    let app = await openApp(scriptedModel(), dataDir);

    t.after(async () => {
        await app?.close();
    });

    const extRoot = app.managedStorage.ensureExternalWorktreeRoot({
        rootPath: join(projectBase, externalWorktreeRootName(app.canonicalDataDir)),
        kind: "project-volume",
    });
    const defaultRoot = app.managedStorage.root("worktrees");

    const addManagedWorktree = (root: string, name: string) => {
        const wtPath = join(root, name);
        const branch = `pocket/${name}`;

        gitIn(repo, "worktree", "add", "-q", "-b", branch, wtPath, head);
        app.managedStorage.recordWorktree(wtPath);

        return { path: wtPath, branch, source: join(repo, "sub"), base: head, gitDir: commonDir };
    };

    const attachSession = async (
        title: string,
        wt: ReturnType<typeof addManagedWorktree>,
        options: { archived?: boolean; ageDays?: number } = {},
    ): Promise<ConversationId> => {
        const { id } = await app.commands.createSession(owner(app), {
            cwd: join(wt.path, "sub"),
            title,
        });

        await app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)]!;

            meta.worktree = wt;

            if (options.archived) {
                meta.archived = true;
            }

            if (options.ageDays !== undefined) {
                meta.updatedAt = Date.now() - options.ageDays * DAY_MS;
            }
        }, context);

        return id;
    };

    // 1. Duplicate basename across roots: pending file ONLY for external root does not affect built-in root.
    const dupDefault = addManagedWorktree(defaultRoot, "dup-111111");
    const dupDefaultId = await attachSession("Built-in dup", dupDefault, { archived: true });
    const dupExtPath = join(extRoot, "dup-111111");

    gitIn(repo, "worktree", "add", "-q", "-b", "pocket/dup-ext-111111", dupExtPath, head);
    const pendingDir = join(dataDir, "worktree-pending");

    mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
    const extPendingStem = pendingWorktreeStem(dupExtPath, defaultRoot);

    writeFileSync(
        join(pendingDir, `${extPendingStem}.json`),
        JSON.stringify({
            path: dupExtPath,
            branch: "pocket/dup-ext-111111",
            source: repo,
            base: head,
            gitDir: commonDir,
        }),
    );

    // 2. Manual vs auto cleanup policy on external root: ignored non-env file + switched clean branch.
    const policyWt = addManagedWorktree(extRoot, "policy-222222");

    writeFileSync(join(policyWt.path, "cache.ignored"), "cache\n");
    gitIn(policyWt.path, "checkout", "-q", "-b", "foreign");
    const policyId = await attachSession("Policy ext", policyWt, { archived: true, ageDays: 45 });

    // 3. Clean idle pocket/ worktree on external root (eligible for auto-cleanup).
    const idleWt = addManagedWorktree(extRoot, "idle-333333");
    const idleId = await attachSession("Idle ext", idleWt, { archived: true, ageDays: 45 });

    // 4. Archived external worktree (< idleDays so auto-cleanup leaves it) for full session removal (v2 proof capture + verified finish).
    const removeWt = addManagedWorktree(extRoot, "remove-444444");
    const removeId = await attachSession("Remove ext", removeWt, { archived: true, ageDays: 5 });

    // 5. Active external worktree to survive offline drive restart.
    const activeWt = addManagedWorktree(extRoot, "active-555555");
    const activeId = await attachSession("Active ext", activeWt);

    // Inventory sees both roots, hides internal marker, isolates duplicate-basename pending record.
    const inv = await app.sessionCleanup.worktreeInventory(owner(app).id);

    assert.ok(inv.roots?.some((r) => r.path === extRoot && r.state === "verified"));
    assert.equal(
        inv.folders.some((f) => f.name === WORKTREE_ROOT_MARKER),
        false,
    );

    const dupDefaultRow = inv.folders.find((f) => f.path === dupDefault.path);
    const dupExtRow = inv.folders.find((f) => f.path === dupExtPath);

    assert.equal(
        dupDefaultRow?.eligibleForRemoval,
        true,
        "built-in dup must not be blocked by external pending",
    );
    assert.equal(dupExtRow?.kind, "pending-creation");

    // Auto-cleanup preserves strict policy: skips policyWt (switched branch + ignored file), removes idleWt.
    app.sessionCleanup.setAutoWorktreeCleanup(owner(app).id, { enabled: true, idleDays: 30 });
    const autoOutcome = await app.sessionCleanup.runAutoWorktreeCleanup("manual");

    assert.ok(autoOutcome !== null);
    assert.ok(autoOutcome.removed.some((r) => r.sessionId === Number(idleId)));
    assert.equal(existsSync(idleWt.path), false);
    assert.ok(autoOutcome.skipped.some((s) => s.sessionId === Number(policyId)));
    assert.equal(existsSync(policyWt.path), true);

    // Manual cleanup preserves its policy: removes policyWt (clean switched branch + ignored non-env).
    const manualOutcomes = await app.sessionCleanup.cleanUp(owner(app).id, [Number(policyId)]);

    assert.equal(manualOutcomes[0]?.done, true);
    assert.equal(existsSync(policyWt.path), false);
    assert.equal(app.sessionMeta(policyId)?.worktree, undefined);

    // Full session removal captures v2 proof and removes external worktree cleanly.
    const removed = await app.sessionCleanup.remove(owner(app).id, [Number(removeId)]);

    assert.equal(removed[0]?.done, true);
    assert.equal(existsSync(removeWt.path), false);
    const deletedProof = (await app.harness.snapshot(DeletedDoc, context))?.items[String(removeId)]
        ?.folders?.worktree;

    assert.ok(deletedProof !== undefined && deletedProof.state === "verified");
    assert.equal(deletedProof.version, 2);

    // Remove the non-standard branch pending fixture and create a valid half-made external pending worktree.
    rmSync(join(pendingDir, `${extPendingStem}.json`), { force: true });
    gitIn(repo, "worktree", "remove", "--force", dupExtPath);
    gitIn(repo, "branch", "-D", "pocket/dup-ext-111111");

    const halfPath = join(extRoot, "half-666666");

    gitIn(repo, "worktree", "add", "-q", "-b", "pocket/half-666666", halfPath, head);
    const halfStem = pendingWorktreeStem(halfPath, defaultRoot);
    const halfPendingFile = join(pendingDir, `${halfStem}.json`);

    writeFileSync(
        halfPendingFile,
        JSON.stringify({
            path: halfPath,
            branch: "pocket/half-666666",
            source: repo,
            base: head,
            gitDir: commonDir,
        }),
    );

    // Simulate offline external drive across restart: startup succeeds, nothing is forgotten or pruned.
    await app.close();
    const parked = `${extRoot}.unmounted`;

    renameSync(extRoot, parked);
    app = await openApp(scriptedModel(), dataDir);

    assert.equal(app.sessionMeta(activeId)?.worktree?.path, activeWt.path);
    assert.equal(
        existsSync(halfPendingFile),
        true,
        "pending file stays while external root is offline",
    );
    assert.equal(gitIn(repo, "rev-parse", "--verify", "refs/heads/pocket/half-666666"), head);

    const offlineInv = await app.sessionCleanup.worktreeInventory(owner(app).id);

    assert.equal(offlineInv.roots?.find((r) => r.path === extRoot)?.state, "unavailable");
    const offlineActiveRow = offlineInv.folders.find((f) => f.path === activeWt.path);

    assert.match(offlineActiveRow?.protectedReason ?? "", /unavailable|offline/i);
    assert.ok(
        offlineInv.staleRegistrations.some(
            (s) => s.path === activeWt.path && /restore access instead of pruning/i.test(s.detail),
        ),
    );
    // Built-in worktree on online dataDir remains unaffected.
    assert.ok(
        offlineInv.folders.some(
            (f) => f.path === dupDefault.path && f.ownership.status === "session",
        ),
    );

    // Restore external drive and restart: half-made external worktree recovers while active session stays intact.
    await app.close();
    renameSync(parked, extRoot);
    app = await openApp(scriptedModel(), dataDir);

    assert.equal(existsSync(halfPendingFile), false, "half-made external pending record recovered");
    assert.equal(existsSync(halfPath), false, "half-made external worktree folder removed");
    assert.equal(existsSync(activeWt.path), true, "active external worktree preserved");
    assert.equal(app.sessionMeta(dupDefaultId)?.worktree?.path, dupDefault.path);
});

test("filePolicy hides external root markers, registry, and adjacent checkouts on parent and child inspection", (t) => {
    const sandbox = makeTempDir(t, tmpdir(), "pp-fp-");
    const dataDir = join(sandbox, "data");
    const parentDir = join(sandbox, "projects");

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(parentDir, { recursive: true });
    const storage = new ManagedStorage(dataDir);
    const extRoot = storage.ensureExternalWorktreeRoot({
        rootPath: join(parentDir, externalWorktreeRootName(storage.canonicalDataDir)),
        kind: "project-volume",
    });
    const wtA = join(extRoot, "wt-a");
    const wtB = join(extRoot, "wt-b");

    mkdirSync(wtA, { recursive: true });
    mkdirSync(wtB, { recursive: true });
    writeFileSync(join(wtA, "a.txt"), "mine\n");
    writeFileSync(join(wtB, "b.txt"), "other\n");
    writeFileSync(join(parentDir, "public.txt"), "ok\n");
    const linkToMarker = join(parentDir, "sneaky-marker");

    symlinkSync(join(extRoot, WORKTREE_ROOT_MARKER), linkToMarker);

    // Non-owner inspecting parent folder: hides external root, its marker, adjacent worktrees, and dataDir registry.
    const parentPolicy = filePolicy({
        dataDir,
        canonicalDataDir: storage.canonicalDataDir,
        managedStorage: storage,
        agentDir: join(sandbox, "agent"),
        cwd: parentDir,
        unrestrictedWorkspace: false,
        session: "1",
        ancestors: new Set(),
        inherited: [],
    });

    assert.equal(parentPolicy.ordinaryTree, false);
    assert.equal(parentPolicy.allow(join(parentDir, "public.txt")), true);
    assert.equal(parentPolicy.allow(extRoot), false);
    assert.equal(parentPolicy.allow(join(extRoot, WORKTREE_ROOT_MARKER)), false);
    assert.equal(parentPolicy.allow(linkToMarker), false);
    assert.equal(parentPolicy.allow(join(wtA, "a.txt")), false);
    assert.equal(parentPolicy.allow(join(dataDir, WORKTREE_ROOT_REGISTRY)), false);

    // Scoped non-owner working inside wt-a: sees wt-a, blocked from marker, wt-b, and registry.
    const childPolicy = filePolicy({
        dataDir,
        canonicalDataDir: storage.canonicalDataDir,
        managedStorage: storage,
        agentDir: join(sandbox, "agent"),
        cwd: wtA,
        unrestrictedWorkspace: false,
        session: "2",
        ancestors: new Set(),
        inherited: [],
    });

    assert.equal(childPolicy.allow(join(wtA, "a.txt")), true);
    assert.equal(childPolicy.allow(join(wtB, "b.txt")), false);
    assert.equal(childPolicy.allow(join(extRoot, WORKTREE_ROOT_MARKER)), false);
    assert.equal(childPolicy.allow(join(dataDir, WORKTREE_ROOT_REGISTRY)), false);

    // Unrestricted guest working inside wt-a: still blocked from marker and registry.
    const guestPolicy = filePolicy({
        dataDir,
        canonicalDataDir: storage.canonicalDataDir,
        managedStorage: storage,
        agentDir: join(sandbox, "agent"),
        cwd: wtA,
        unrestrictedWorkspace: true,
        session: "2",
        ancestors: new Set(),
        inherited: [],
    });

    assert.equal(guestPolicy.allow(join(extRoot, WORKTREE_ROOT_MARKER)), false);
    assert.equal(guestPolicy.allow(join(dataDir, WORKTREE_ROOT_REGISTRY)), false);
});

test("ManagedStorage revalidates marker removal live, reconciles returning offline roots with preview, and isolates live per-root I/O errors", async (t) => {
    const profileBase = makeTempDir(t, tmpdir(), "pp-ms-reval-");
    const extParentA = makeTempDir(t, separateDeviceParent(), "pp-ms-reval-a-");
    const extParentB = makeTempDir(t, separateDeviceParent(), "pp-ms-reval-b-");
    const dataDir = join(profileBase, "data");

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const repo = initRepo(join(extParentA, "repo"));
    const storage1 = new ManagedStorage(dataDir);
    const rootA = join(extParentA, externalWorktreeRootName(storage1.canonicalDataDir));
    const rootB = join(extParentB, externalWorktreeRootName(storage1.canonicalDataDir));

    storage1.ensureExternalWorktreeRoot({ rootPath: rootA, kind: "project-volume" });
    storage1.ensureExternalWorktreeRoot({ rootPath: rootB, kind: "override" });

    const wtA = join(rootA, "wt-a");

    mkdirSync(wtA, { mode: 0o700 });
    storage1.recordWorktree(wtA);
    const oldProof = storage1.captureWorktree(wtA);

    assert.equal(oldProof.state, "verified");

    // 1. Missing-on-reopen -> restored-before-restart: preview and ManagedStorage agree once exact root returns.
    const aside = `${rootA}.offline`;

    renameSync(rootA, aside);
    const storage2 = new ManagedStorage(dataDir);

    assert.equal(storage2.worktreeRootState(wtA)?.state, "unavailable");
    renameSync(aside, rootA);
    const previewReturned = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        registry: storage2.worktreeRootRegistry(),
    });

    assert.equal(previewReturned.status, "ready");
    assert.equal(storage2.worktreeRootState(wtA)?.state, "verified");
    assert.equal(
        storage2.ensureExternalWorktreeRoot({ rootPath: rootA, kind: "project-volume" }),
        rootA,
    );
    assert.equal(storage2.worktreeFolder(wtA), wtA);
    assert.equal(storage2.verifiedWorktreeFolder(wtA, oldProof), wtA);
    assert.equal(storage2.captureWorktree(wtA).state, "verified");

    // 2. Removing the marker AFTER open denies all point-of-use operations immediately.
    const markerPath = join(rootA, WORKTREE_ROOT_MARKER);

    renameSync(markerPath, `${markerPath}.bak`);
    assert.equal(storage2.worktreeRootState(wtA)?.state, "untrusted");
    assert.equal(storage2.worktreeRoots().find((r) => r.path === rootB)?.state, "verified");
    assert.throws(() => storage2.worktreeFolder(wtA));
    assert.throws(() => storage2.verifiedWorktreeFolder(wtA, oldProof));
    assert.throws(() =>
        storage2.ensureExternalWorktreeRoot({ rootPath: rootA, kind: "project-volume" }),
    );
    assert.throws(() => storage2.recordWorktree(join(rootA, "wt-new")));
    assert.equal(storage2.captureWorktree(wtA).state, "changed");
    renameSync(`${markerPath}.bak`, markerPath);

    // 3. Live non-ENOENT inspection error (EACCES) on rootA is isolated in worktreeRoots()/worktreeRootState().
    if (
        process.platform !== "win32" &&
        typeof process.getuid === "function" &&
        process.getuid() !== 0
    ) {
        chmodSync(extParentA, 0o000);

        try {
            const roots = storage2.worktreeRoots();

            assert.equal(roots.find((r) => r.kind === "data-dir")?.state, "verified");
            assert.equal(roots.find((r) => r.path === rootA)?.state, "untrusted");
            assert.equal(roots.find((r) => r.path === rootB)?.state, "verified");
            assert.equal(storage2.worktreeRootState(wtA)?.state, "untrusted");
            assert.throws(() => storage2.worktreeFolder(wtA));
            assert.throws(() => storage2.verifiedWorktreeFolder(wtA, oldProof));
        } finally {
            chmodSync(extParentA, 0o700);
        }
    }
});

test("ManagedStorage rejects changed, malformed, missing, or unreadable live registry without stale preview or overwriting on new root creation", async (t) => {
    const profileBase = makeTempDir(t, tmpdir(), "pp-ms-reg-");
    const extParentA = makeTempDir(t, separateDeviceParent(), "pp-ms-reg-a-");
    const extParentB = makeTempDir(t, separateDeviceParent(), "pp-ms-reg-b-");
    const dataDir = join(profileBase, "data");

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const extRepo = initRepo(join(extParentA, "repo"));
    const sameVolRepo = initRepo(join(profileBase, "local-repo"));
    const storage = new ManagedStorage(dataDir);
    const rootA = join(extParentA, externalWorktreeRootName(storage.canonicalDataDir));
    const rootB = join(extParentB, externalWorktreeRootName(storage.canonicalDataDir));
    const registryFile = join(storage.canonicalDataDir, WORKTREE_ROOT_REGISTRY);

    // Never-initialized profile reports an empty live registry and allows first creation.
    assert.deepEqual(storage.worktreeRootRegistry()?.roots, []);
    storage.ensureExternalWorktreeRoot({ rootPath: rootA, kind: "project-volume" });
    const wtA = join(rootA, "wt-a");

    mkdirSync(wtA, { mode: 0o700 });
    storage.recordWorktree(wtA);
    const oldProof = storage.captureWorktree(wtA);

    assert.equal(oldProof.state, "verified");
    const goodRegistryRaw = readFileSync(registryFile, "utf8");
    const parsedGood = JSON.parse(goodRegistryRaw) as {
        version: number;
        profileId: string;
        roots: Record<string, unknown>[];
    };

    const assertRefusedCleanly = async (label: string, corruptedRaw: string | null) => {
        if (corruptedRaw === null) {
            rmSync(registryFile, { force: true });
        } else {
            writeFileSync(registryFile, corruptedRaw, { mode: 0o600 });
        }

        // Live registry getter must not return stale cached records; preview blocks external root.
        assert.equal(storage.worktreeRootRegistry(), null, `${label}: worktreeRootRegistry`);
        const extPreview = await previewWorktreePlacement({
            cwd: extRepo,
            dataDir,
            registry: storage.worktreeRootRegistry(),
        });

        assert.equal(extPreview.ok, false, `${label}: preview must block`);
        assert.equal(extPreview.code, "untrusted-existing-root");

        // Unrelated built-in <dataDir>/worktrees root remains healthy and usable.
        assert.equal(
            storage.worktreeRoots().find((r) => r.kind === "data-dir")?.state,
            "verified",
            `${label}: built-in root stays verified`,
        );
        const localPreview = await previewWorktreePlacement({
            cwd: sameVolRepo,
            dataDir,
            registry: storage.worktreeRootRegistry(),
        });

        assert.equal(localPreview.status, "ready", `${label}: built-in root preview stays ready`);

        // Ensuring a brand-new second root must fail before mkdir, leave registry untouched, and never restore oldProof.
        assert.throws(() =>
            storage.ensureExternalWorktreeRoot({ rootPath: rootB, kind: "override" }),
        );
        assert.equal(existsSync(rootB), false, `${label}: no new root folder created`);

        if (corruptedRaw === null) {
            assert.equal(
                existsSync(registryFile),
                false,
                `${label}: missing registry not recreated`,
            );
        } else {
            assert.equal(
                readFileSync(registryFile, "utf8"),
                corruptedRaw,
                `${label}: registry file unchanged`,
            );
        }

        assert.throws(
            () => storage.verifiedWorktreeFolder(wtA, oldProof),
            `${label}: prior proof stays refused`,
        );
    };

    // 1. Kind changed after open
    await assertRefusedCleanly(
        "kind-changed",
        JSON.stringify({
            ...parsedGood,
            roots: [{ ...parsedGood.roots[0], kind: "override" }],
        }),
    );
    // 2. Corrupted / unreadable JSON after open
    await assertRefusedCleanly("corrupt-json", "{not-json");
    // 3. Unexpected extra record injected after open (no silent adoption)
    await assertRefusedCleanly(
        "extra-record",
        JSON.stringify({
            ...parsedGood,
            roots: [
                ...parsedGood.roots,
                {
                    path: rootB,
                    rootId: "99:99:99",
                    token: "a".repeat(64),
                    kind: "override",
                    createdAt: Date.now(),
                },
            ],
        }),
    );
    // 4. Malformed entry appended alongside valid record
    await assertRefusedCleanly(
        "malformed-entry",
        JSON.stringify({ ...parsedGood, roots: [...parsedGood.roots, { path: "relative" }] }),
    );
    // 5. Registry deleted after initialization
    await assertRefusedCleanly("deleted-registry", null);

    // 6. Never-initialized instance refuses when an unexpected registry file appears externally.
    const freshBase = makeTempDir(t, tmpdir(), "pp-ms-fresh-");
    const freshData = join(freshBase, "data");

    mkdirSync(freshData, { recursive: true, mode: 0o700 });
    const freshStorage = new ManagedStorage(freshData);

    assert.deepEqual(freshStorage.worktreeRootRegistry()?.roots, []);
    const externalReg = join(freshStorage.canonicalDataDir, WORKTREE_ROOT_REGISTRY);
    const unexpectedRaw = JSON.stringify({
        version: 1,
        profileId: parsedGood.profileId,
        roots: [],
    });

    writeFileSync(externalReg, unexpectedRaw, { mode: 0o600 });
    assert.equal(freshStorage.worktreeRootRegistry(), null);
    const freshRoot = join(extParentB, externalWorktreeRootName(freshStorage.canonicalDataDir));

    assert.throws(() =>
        freshStorage.ensureExternalWorktreeRoot({ rootPath: freshRoot, kind: "override" }),
    );
    assert.equal(existsSync(freshRoot), false);
    assert.equal(readFileSync(externalReg, "utf8"), unexpectedRaw);
});
