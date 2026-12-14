import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
    alignToBlock,
    estimateWorktreeBytes,
    externalWorktreeRootName,
    type ManagedWorktreeRootRecord,
    MIN_HEADROOM_BYTES,
    previewWorktreePlacement,
    profileTagForDataDir,
    readVolumeInfo,
    requiredHeadroomBytes,
    resolveWorktreeProject,
    selectWorktreeRoot,
    verifyExternalWorktreeRoot,
    WORKTREE_ROOT_MARKER,
    WORKTREE_ROOT_REGISTRY,
    type WorktreeRootRegistry,
    WorktreeSpaceLedger,
    type WorktreeStorageFsOps,
} from "../src/server/worktree-storage.ts";

const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function makeTempDir(t: TestContext, base: string, prefix: string): string {
    const dir = realpathSync.native(mkdtempSync(join(base, prefix)));

    t.after(() => rmSync(dir, { recursive: true, force: true }));

    return dir;
}

function initRepo(dir: string, files: Record<string, string | Buffer> = {}): string {
    mkdirSync(dir, { recursive: true });
    gitIn(dir, "init", "-q");
    gitIn(dir, "config", "core.autocrlf", "false");
    gitIn(dir, "config", "user.email", "test@example.com");
    gitIn(dir, "config", "user.name", "Tester");

    const entries =
        Object.keys(files).length > 0
            ? files
            : { "README.md": "hello\n", "sub/app.ts": "export const x = 1;\n" };

    for (const [rel, content] of Object.entries(entries)) {
        const full = join(dir, rel);

        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
    }

    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-qm", "init");

    return realpathSync.native(dir);
}

function listFilesRecursive(dir: string): string[] {
    const out: string[] = [];

    const walk = (folder: string) => {
        for (const entry of readdirSync(folder, { withFileTypes: true })) {
            const full = join(folder, entry.name);

            if (entry.isDirectory()) {
                walk(full);
            } else {
                out.push(full);
            }
        }
    };

    walk(dir);

    return out.sort();
}

function makeFakeSpaceFs(availableBytes: number): WorktreeStorageFsOps {
    const bsize = 4096n;
    const bavail = BigInt(Math.max(0, Math.floor(availableBytes / 4096)));

    return {
        statfsSync: () => ({ bsize, bavail, blocks: bavail + 1024n }),
    };
}

function findSeparateDeviceParent(): string | undefined {
    const primary = realpathSync.native(tmpdir());
    const primaryDev = lstatSync(primary, { bigint: true }).dev;

    for (const candidate of ["/var/tmp", "/tmp"]) {
        if (!existsSync(candidate)) {
            continue;
        }

        const real = realpathSync.native(candidate);

        if (lstatSync(real, { bigint: true }).dev !== primaryDev) {
            return real;
        }
    }

    return undefined;
}

test("same-volume repo reuses <dataDir>/worktrees without creating new directories", async (t) => {
    const sandbox = makeTempDir(t, tmpdir(), "pp-wt-same-");
    const dataDir = join(sandbox, "data");
    const worktreesDir = join(dataDir, "worktrees");

    mkdirSync(worktreesDir, { recursive: true });
    const repo = initRepo(join(sandbox, "repo"));
    const preview = await previewWorktreePlacement({ cwd: join(repo, "sub"), dataDir });

    assert.equal(preview.ok, true);
    assert.equal(preview.status, "ready");
    assert.equal(preview.placement?.mode, "data-dir");
    assert.equal(preview.placement?.rootPath, worktreesDir);
    assert.equal(preview.placement?.exists, true);
    assert.equal(preview.placement?.sameVolumeAsProject, true);
    assert.equal(preview.placement?.projectRoot, repo);
    assert.equal(existsSync(join(dataDir, WORKTREE_ROOT_REGISTRY)), false);
});

test("cross-device repo, subfolder, symlink, and legacy profile-device worktree forks place on project volume", async (t) => {
    const otherParent = findSeparateDeviceParent();
    const profileBase = makeTempDir(t, tmpdir(), "pp-wt-prof-");
    const dataDir = join(profileBase, "data");
    const dataWorktrees = join(dataDir, "worktrees");

    mkdirSync(dataWorktrees, { recursive: true });

    if (otherParent !== undefined) {
        const projectBase = makeTempDir(t, otherParent, "pp-wt-proj-");
        const repo = initRepo(join(projectBase, "repo"));
        const expectedRoot = join(projectBase, externalWorktreeRootName(dataDir));

        // Direct repo + subfolder
        const direct = await previewWorktreePlacement({ cwd: join(repo, "sub"), dataDir });

        assert.equal(direct.ok, true);
        assert.equal(direct.placement?.mode, "project-volume");
        assert.equal(direct.placement?.rootPath, expectedRoot);
        assert.equal(direct.placement?.exists, false);
        assert.equal(direct.placement?.sameVolumeAsProject, true);
        assert.equal(direct.placement?.projectRoot, repo);
        assert.equal(existsSync(expectedRoot), false, "preview must be strictly read-only");

        // Symlinked path on profile device pointing to project repo
        const repoLink = join(profileBase, "repo-alias");

        symlinkSync(repo, repoLink);
        const viaLink = await previewWorktreePlacement({ cwd: join(repoLink, "sub"), dataDir });

        assert.equal(viaLink.ok, true);
        assert.equal(viaLink.placement?.rootPath, expectedRoot);
        assert.equal(viaLink.placement?.projectRoot, repo);

        // Legacy linked worktree living on profile device (dev 57), plus a second-generation worktree
        const legacyWt = join(dataWorktrees, "legacy-111111");
        const secondWt = join(dataWorktrees, "legacy-222222");

        gitIn(repo, "worktree", "add", "-q", "-b", "pocket/legacy-111111", legacyWt, "HEAD");
        gitIn(legacyWt, "worktree", "add", "-q", "-b", "pocket/legacy-222222", secondWt, "HEAD");

        const fromLegacy = await previewWorktreePlacement({ cwd: join(legacyWt, "sub"), dataDir });
        const fromSecond = await previewWorktreePlacement({ cwd: join(secondWt, "sub"), dataDir });

        assert.equal(fromLegacy.ok, true);
        assert.equal(fromLegacy.placement?.mode, "project-volume");
        assert.equal(fromLegacy.placement?.rootPath, expectedRoot);
        assert.equal(fromLegacy.placement?.projectRoot, repo);
        assert.equal(fromSecond.ok, true);
        assert.equal(fromSecond.placement?.mode, "project-volume");
        assert.equal(fromSecond.placement?.rootPath, expectedRoot);
        assert.equal(fromSecond.placement?.projectRoot, repo);

        // Profile isolation: a second profile gets a distinct root name beside the same repo
        const otherProfile = join(profileBase, "data-b");

        mkdirSync(join(otherProfile, "worktrees"), { recursive: true });
        const secondProfile = await previewWorktreePlacement({ cwd: repo, dataDir: otherProfile });

        assert.equal(secondProfile.ok, true);
        assert.notEqual(secondProfile.placement?.rootPath, expectedRoot);
        assert.equal(dirname(secondProfile.placement!.rootPath), projectBase);
    } else {
        // Fallback when test host has only one filesystem: simulate distinct dev IDs cleanly.
        const projectBase = makeTempDir(t, tmpdir(), "pp-wt-sim-");
        const repo = initRepo(join(projectBase, "repo"));
        const resolved = await resolveWorktreeProject(repo);

        assert.equal(resolved.ok, true);
        const origLstat = (target: string) =>
            lstatSync(target, { bigint: true, throwIfNoEntry: false });
        const selection = selectWorktreeRoot({
            dataDir,
            project: resolved.project,
            fsOps: {
                lstatSync: (target) => {
                    const stat = origLstat(target);

                    if (stat === undefined) {
                        return undefined;
                    }

                    const simulatedDev = target.startsWith(projectBase) ? 9001n : 9002n;

                    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
                        dev: simulatedDev,
                    });
                },
            },
        });

        assert.equal(selection.ok, true);
        assert.equal(selection.mode, "project-volume");
        assert.equal(selection.rootPath, join(projectBase, externalWorktreeRootName(dataDir)));
    }
});

test("enclosing git repo is skipped so worktree root never lands inside any git tree", async (t) => {
    const sandbox = makeTempDir(t, tmpdir(), "pp-wt-nest-");
    const dataDir = join(sandbox, "data");

    mkdirSync(join(dataDir, "worktrees"), { recursive: true });
    const outer = initRepo(join(sandbox, "outer"));
    const inner = initRepo(join(outer, "packages", "inner"));
    const resolved = await resolveWorktreeProject(inner);

    assert.equal(resolved.ok, true);

    const origLstat = (target: string) =>
        lstatSync(target, { bigint: true, throwIfNoEntry: false });
    const selection = selectWorktreeRoot({
        dataDir,
        project: resolved.project,
        fsOps: {
            lstatSync: (target) => {
                const stat = origLstat(target);

                if (stat === undefined) {
                    return undefined;
                }

                // Force project tree + sandbox onto dev 7001 and dataDir onto dev 7002.
                const dev = target.startsWith(dataDir) ? 7002n : 7001n;

                return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev });
            },
        },
    });

    assert.equal(selection.ok, true);
    assert.equal(selection.mode, "project-volume");
    assert.equal(selection.parentPath, sandbox);
    assert.equal(selection.rootPath, join(sandbox, externalWorktreeRootName(dataDir)));
});

test("mount-point boundary and non-writable parent fail closed with guidance and never fall back to dataDir", async (t) => {
    const sandbox = makeTempDir(t, tmpdir(), "pp-wt-mount-");
    const dataDir = join(sandbox, "data");

    mkdirSync(join(dataDir, "worktrees"), { recursive: true });
    const repo = initRepo(join(sandbox, "mounted-repo"));
    const resolved = await resolveWorktreeProject(repo);

    assert.equal(resolved.ok, true);
    const origLstat = (target: string) =>
        lstatSync(target, { bigint: true, throwIfNoEntry: false });

    // Repo itself is a mount point (dev 8001), parent `sandbox` and `dataDir` are on dev 8002.
    const mountBlocked = selectWorktreeRoot({
        dataDir,
        project: resolved.project,
        fsOps: {
            lstatSync: (target) => {
                const stat = origLstat(target);

                if (stat === undefined) {
                    return undefined;
                }

                const dev = target === repo || target.startsWith(repo + "/") ? 8001n : 8002n;

                return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev });
            },
        },
    });

    assert.equal(mountBlocked.ok, false);
    assert.equal(mountBlocked.code, "no-safe-volume-root");
    assert.ok(mountBlocked.guidance.some((line) => line.includes("--worktrees")));
    assert.ok(mountBlocked.guidance.some((line) => line.includes("without a worktree")));

    // Parent on same volume is not writable -> fail closed, no fallback to dataDir.
    const readonlyBlocked = selectWorktreeRoot({
        dataDir,
        project: resolved.project,
        fsOps: {
            lstatSync: (target) => {
                const stat = origLstat(target);

                if (stat === undefined) {
                    return undefined;
                }

                const dev = target.startsWith(dataDir) ? 8002n : 8001n;

                return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev });
            },
            accessWritableSync: () => false,
        },
    });

    assert.equal(readonlyBlocked.ok, false);
    assert.equal(readonlyBlocked.code, "root-not-writable");
});

test("never adopts unknown existing folders and verifies registered roots with marker and identity", async (t) => {
    const sandbox = makeTempDir(t, tmpdir(), "pp-wt-trust-");
    const dataDir = join(sandbox, "data");
    const projectParent = join(sandbox, "vol");

    mkdirSync(join(dataDir, "worktrees"), { recursive: true });
    mkdirSync(projectParent, { recursive: true });
    const repo = initRepo(join(projectParent, "repo"));
    const resolved = await resolveWorktreeProject(repo);

    assert.equal(resolved.ok, true);
    const rootPath = join(projectParent, externalWorktreeRootName(dataDir));
    const origLstat = (target: string) =>
        lstatSync(target, { bigint: true, throwIfNoEntry: false });
    const crossDevFs: WorktreeStorageFsOps = {
        lstatSync: (target) => {
            const stat = origLstat(target);

            if (stat === undefined) {
                return undefined;
            }

            const dev = target.startsWith(projectParent) ? 6001n : 6002n;

            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev });
        },
    };

    // Unregistered pre-existing directory at the sibling root path must be refused.
    mkdirSync(rootPath, { mode: 0o700 });
    writeFileSync(join(rootPath, "user-file.txt"), "keep me\n");

    const refused = selectWorktreeRoot({
        dataDir,
        project: resolved.project,
        registry: null,
        fsOps: crossDevFs,
    });

    assert.equal(refused.ok, false);
    assert.equal(refused.code, "untrusted-existing-root");

    // Properly registered root with matching token + marker + dev:ino:birth verifies cleanly.
    const token = randomBytes(32).toString("hex");
    const marker = {
        version: 1,
        profileId: profileTagForDataDir(dataDir),
        dataPath: dataDir,
        token,
        kind: "project-volume" as const,
        createdAt: Date.now(),
    };

    writeFileSync(join(rootPath, WORKTREE_ROOT_MARKER), JSON.stringify(marker), { mode: 0o600 });
    const rootStat = origLstat(rootPath)!;
    const record: ManagedWorktreeRootRecord = {
        path: rootPath,
        rootId: `6001:${rootStat.ino}:${rootStat.birthtimeNs}`,
        token,
        kind: "project-volume",
        createdAt: marker.createdAt,
    };
    const registry: WorktreeRootRegistry = {
        version: 1,
        profileId: marker.profileId,
        roots: [record],
    };

    const accepted = selectWorktreeRoot({
        dataDir,
        project: resolved.project,
        registry,
        fsOps: crossDevFs,
    });

    assert.equal(accepted.ok, true);
    assert.equal(accepted.exists, true);
    assert.equal(accepted.rootPath, rootPath);

    // Replacing the root directory invalidates verification even if marker is copied over.
    const moved = `${rootPath}.old`;

    renameSync(rootPath, moved);
    mkdirSync(rootPath, { mode: 0o700 });
    writeFileSync(join(rootPath, WORKTREE_ROOT_MARKER), JSON.stringify(marker), { mode: 0o600 });

    const replaced = verifyExternalWorktreeRoot(rootPath, dataDir, record, crossDevFs);

    assert.equal(replaced.ok, false);
    assert.equal(replaced.code, "changed");

    // Wrong-token marker is untrusted.
    rmSync(rootPath, { recursive: true, force: true });
    renameSync(moved, rootPath);
    writeFileSync(
        join(rootPath, WORKTREE_ROOT_MARKER),
        JSON.stringify({ ...marker, token: "f".repeat(64) }),
        { mode: 0o600 },
    );
    const badMarker = verifyExternalWorktreeRoot(rootPath, dataDir, record, crossDevFs);

    assert.equal(badMarker.ok, false);
    assert.equal(badMarker.code, "untrusted");
});

test("explicit launch-time override isolates under profile leaf and rejects unsafe overrides", async (t) => {
    const sandbox = makeTempDir(t, tmpdir(), "pp-wt-ovr-");
    const dataDir = join(sandbox, "data");
    const overrideDir = join(sandbox, "custom-worktrees");

    mkdirSync(join(dataDir, "worktrees"), { recursive: true });
    mkdirSync(overrideDir, { recursive: true });
    const repo = initRepo(join(sandbox, "repo"));

    const preview = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        overrideDir: `${overrideDir}/`,
    });

    assert.equal(preview.ok, true);
    assert.equal(preview.placement?.mode, "override");
    assert.equal(preview.placement?.rootPath, join(overrideDir, externalWorktreeRootName(dataDir)));
    assert.equal(preview.placement?.exists, false);

    // Symlink override is refused.
    const linkOverride = join(sandbox, "link-override");

    symlinkSync(overrideDir, linkOverride);
    const viaLink = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        overrideDir: linkOverride,
    });

    assert.equal(viaLink.ok, false);
    assert.equal(viaLink.code, "override-invalid");

    // Override pointing to a shared volume/parent containing the repo still isolates under `.pi-pocket-worktrees-<tag>`.
    const sharedParent = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        overrideDir: sandbox,
    });

    assert.equal(sharedParent.ok, true);
    assert.equal(sharedParent.placement?.mode, "override");
    assert.equal(
        sharedParent.placement?.rootPath,
        join(sandbox, externalWorktreeRootName(dataDir)),
    );

    // Override inside dataDir (other than <dataDir>/worktrees) is refused.
    const insideData = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        overrideDir: dataDir,
    });

    assert.equal(insideData.ok, false);
    assert.equal(insideData.code, "override-overlap");

    // Override inside repo is refused.
    const insideRepo = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        overrideDir: join(repo, "sub"),
    });

    assert.equal(insideRepo.ok, false);
    assert.equal(insideRepo.code, "override-overlap");

    // Missing override is refused.
    const missing = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        overrideDir: join(sandbox, "does-not-exist"),
    });

    assert.equal(missing.ok, false);
    assert.equal(missing.code, "override-unavailable");
});

test("capacity estimate counts tracked, modified growth, untracked, and .worktreeinclude files without writing git objects", async (t) => {
    const sandbox = makeTempDir(t, tmpdir(), "pp-wt-cap-");
    const dataDir = join(sandbox, "data");

    mkdirSync(join(dataDir, "worktrees"), { recursive: true });
    const repo = initRepo(join(sandbox, "repo"), {
        "a.bin": Buffer.alloc(10_000, 1),
        ".gitignore": "node_modules/\nsecret.bin\n",
        ".worktreeinclude": "node_modules\nsecret.bin\n",
    });

    // Grow tracked file by +20 KiB, add untracked file, add ignored file in .worktreeinclude, and symlinked dir.
    writeFileSync(join(repo, "a.bin"), Buffer.alloc(30_000, 2));
    writeFileSync(join(repo, "untracked.bin"), Buffer.alloc(12_000, 3));
    writeFileSync(join(repo, "secret.bin"), Buffer.alloc(16_000, 4));
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "huge.bin"), Buffer.alloc(500_000, 5));

    const objectsBefore = listFilesRecursive(join(repo, ".git", "objects"));
    const resolved = await resolveWorktreeProject(repo);

    assert.equal(resolved.ok, true);
    const est = await estimateWorktreeBytes(resolved.project, { allocUnit: 4096 });
    const objectsAfter = listFilesRecursive(join(repo, ".git", "objects"));

    assert.deepEqual(
        objectsAfter,
        objectsBefore,
        "read-only estimation must never write git objects (no git stash create)",
    );
    assert.ok(est.breakdown.trackedBytes >= alignToBlock(10_000, 4096));
    assert.equal(
        est.breakdown.modifiedBytes,
        alignToBlock(30_000, 4096) - alignToBlock(10_000, 4096),
    );
    assert.equal(est.breakdown.untrackedBytes, alignToBlock(12_000, 4096));
    assert.equal(
        est.breakdown.includeBytes,
        alignToBlock(16_000, 4096),
        "regular .worktreeinclude file counted; node_modules directory is symlinked (0 copy bytes)",
    );
    assert.equal(
        est.estimatedBytes,
        est.breakdown.trackedBytes +
            est.breakdown.modifiedBytes +
            est.breakdown.untrackedBytes +
            est.breakdown.includeBytes,
    );
    assert.ok(est.caveats.length > 0);
});

test("low-space preflight, tight-space warning, unverified volume, and concurrent reservation ledger", async (t) => {
    const sandbox = makeTempDir(t, tmpdir(), "pp-wt-space-");
    const dataDir = join(sandbox, "data");

    mkdirSync(join(dataDir, "worktrees"), { recursive: true });
    const repo = initRepo(join(sandbox, "repo"), {
        "payload.bin": Buffer.alloc(2 * 1024 * 1024, 7),
    });

    // Insufficient space (below estimated + 256 MiB headroom floor)
    const low = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        fsOps: makeFakeSpaceFs(100 * 1024 * 1024),
    });

    assert.equal(low.ok, false);
    assert.equal(low.status, "low-space");
    assert.equal(low.code, "insufficient-space");
    assert.ok(low.space!.requiredBytes >= MIN_HEADROOM_BYTES);
    assert.ok((low.guidance?.length ?? 0) > 0);

    // Tight space (passes requiredBytes, triggers advisory lowSpaceWarning below 1 GiB remaining)
    const tight = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        fsOps: makeFakeSpaceFs(400 * 1024 * 1024),
    });

    assert.equal(tight.ok, true);
    assert.equal(tight.status, "ready");
    assert.equal(tight.space?.lowSpaceWarning, true);

    // Unverified statfs fails closed
    const unverified = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        fsOps: { statfsSync: () => undefined },
    });

    assert.equal(unverified.ok, false);
    assert.equal(unverified.status, "blocked");
    assert.equal(unverified.code, "unverified-volume");

    // Concurrent add accounting via WorktreeSpaceLedger
    const ledger = new WorktreeSpaceLedger();
    const vol = readVolumeInfo(dataDir)!;
    const estBytes = 200 * 1024 * 1024;
    const availBytes = 600 * 1024 * 1024;
    const first = ledger.tryReserve({
        volumeKey: vol.volumeKey,
        availableBytes: availBytes,
        estimatedBytes: estBytes,
    });

    assert.equal(first.ok, true);
    // 200 MiB * 1.25 = 250 MiB reserved -> 350 MiB left < 200 MiB + 256 MiB headroom = 456 MiB required.
    assert.equal(ledger.reservedBytes(vol.volumeKey), 250 * 1024 * 1024);

    const second = ledger.tryReserve({
        volumeKey: vol.volumeKey,
        availableBytes: availBytes,
        estimatedBytes: estBytes,
    });

    assert.equal(second.ok, false);
    assert.equal(second.effectiveAvailableBytes, 350 * 1024 * 1024);
    assert.equal(second.requiredBytes, estBytes + requiredHeadroomBytes(estBytes));

    // Preview also observes active in-flight reservations
    const duringFlight = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        ledger,
        fsOps: makeFakeSpaceFs(300 * 1024 * 1024),
    });

    assert.equal(duringFlight.ok, false);
    assert.equal(duringFlight.status, "low-space");
    assert.equal(duringFlight.space?.inFlightReservedBytes, 250 * 1024 * 1024);

    // Releasing first reservation restores capacity (idempotent release)
    first.release();
    first.release();
    assert.equal(ledger.reservedBytes(vol.volumeKey), 0);

    const retry = ledger.tryReserve({
        volumeKey: vol.volumeKey,
        availableBytes: availBytes,
        estimatedBytes: estBytes,
    });

    assert.equal(retry.ok, true);
    retry.release();
});

test("Stage 1 safety fixes: separate-git-dir, sibling forks under override, missing/EIO registered root, win32/UNC, BAD blob, abort, and non-owner guard", async (t) => {
    const sandbox = makeTempDir(t, tmpdir(), "pp-wt-s1fix-");
    const dataDir = join(sandbox, "data");
    const dataWorktrees = join(dataDir, "worktrees");

    mkdirSync(dataWorktrees, { recursive: true });

    // 1. --separate-git-dir: main checkout on dev 92, metadata + profile on dev 57 -> selects project volume 92.
    const metaDir = join(sandbox, "meta.git");
    const projParent = join(sandbox, "proj92");
    const sepRepo = join(projParent, "repo");

    mkdirSync(sepRepo, { recursive: true });
    gitIn(sepRepo, "init", "-q", `--separate-git-dir=${metaDir}`);
    gitIn(sepRepo, "config", "core.autocrlf", "false");
    gitIn(sepRepo, "config", "user.email", "test@example.com");
    gitIn(sepRepo, "config", "user.name", "Tester");
    writeFileSync(join(sepRepo, "a.txt"), "hello\n");
    gitIn(sepRepo, "add", "-A");
    gitIn(sepRepo, "commit", "-qm", "init");

    const origLstat = (target: string) =>
        lstatSync(target, { bigint: true, throwIfNoEntry: false });
    const sepDevFs: WorktreeStorageFsOps = {
        lstatSync: (target) => {
            const st = origLstat(target);

            if (st === undefined) {
                return undefined;
            }

            const dev = target.startsWith(projParent) ? 92n : 57n;

            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev });
        },
        statfsSync: () => ({ bsize: 4096n, bavail: 500_000n, blocks: 1_000_000n }),
    };
    const sepPreview = await previewWorktreePlacement({ cwd: sepRepo, dataDir, fsOps: sepDevFs });

    assert.equal(sepPreview.ok, true);
    assert.equal(sepPreview.placement?.mode, "project-volume");
    assert.equal(sepPreview.placement?.volumeKey, "dev:92");
    assert.equal(sepPreview.placement?.projectRoot, sepRepo);

    // Non-owner cannot initialize a brand-new external root.
    const nonOwner = await previewWorktreePlacement({
        cwd: sepRepo,
        dataDir,
        allowCreateExternalRoot: false,
        fsOps: sepDevFs,
    });

    assert.equal(nonOwner.ok, false);
    assert.equal(nonOwner.code, "owner-required-for-new-root");

    // Linked worktree of a --separate-git-dir repo (where Git lists only metadata dir): fails closed rather than guessing dev 57.
    const sepLinked = join(sandbox, "sep-linked");

    gitIn(sepRepo, "worktree", "add", "-q", "-b", "pocket/sep-linked", sepLinked, "HEAD");
    const sepLinkedPreview = await previewWorktreePlacement({
        cwd: sepLinked,
        dataDir,
        fsOps: sepDevFs,
    });

    assert.equal(sepLinkedPreview.ok, false);
    assert.equal(sepLinkedPreview.code, "git-error");

    // 2. Sibling fork from a linked worktree inside a registered override root (and inside same-device data-dir).
    const normalRepo = initRepo(join(sandbox, "normal-repo"));
    const overrideParent = join(sandbox, "ovr");
    const overrideRoot = join(overrideParent, externalWorktreeRootName(dataDir));

    mkdirSync(overrideRoot, { recursive: true, mode: 0o700 });
    const token = randomBytes(32).toString("hex");
    const ovrMarker = {
        version: 1,
        profileId: profileTagForDataDir(dataDir),
        dataPath: dataDir,
        token,
        kind: "override" as const,
        createdAt: Date.now(),
    };

    writeFileSync(join(overrideRoot, WORKTREE_ROOT_MARKER), JSON.stringify(ovrMarker), {
        mode: 0o600,
    });
    const ovrStat = origLstat(overrideRoot)!;
    const ovrRecord: ManagedWorktreeRootRecord = {
        path: overrideRoot,
        rootId: `${ovrStat.dev}:${ovrStat.ino}:${ovrStat.birthtimeNs}`,
        token,
        kind: "override",
        createdAt: ovrMarker.createdAt,
    };
    const ovrRegistry: WorktreeRootRegistry = {
        version: 1,
        profileId: ovrMarker.profileId,
        roots: [ovrRecord],
    };
    const childWt = join(overrideRoot, "wt-1");

    gitIn(normalRepo, "worktree", "add", "-q", "-b", "pocket/wt-1", childWt, "HEAD");
    const childPreview = await previewWorktreePlacement({
        cwd: childWt,
        dataDir,
        overrideDir: overrideParent,
        registry: ovrRegistry,
    });

    assert.equal(childPreview.ok, true);
    assert.equal(childPreview.placement?.mode, "override");
    assert.equal(childPreview.placement?.rootPath, overrideRoot);

    // Same-device legacy <dataDir>/worktrees sibling fork stays mode: "data-dir".
    const legacyChild = join(dataWorktrees, "wt-legacy-same");

    gitIn(normalRepo, "worktree", "add", "-q", "-b", "pocket/wt-legacy-same", legacyChild, "HEAD");
    const sameLegacyPreview = await previewWorktreePlacement({ cwd: legacyChild, dataDir });

    assert.equal(sameLegacyPreview.ok, true);
    assert.equal(sameLegacyPreview.placement?.mode, "data-dir");
    assert.equal(sameLegacyPreview.placement?.rootPath, dataWorktrees);

    // 3. Registered-but-missing root blocks (never returns ready), and EIO returns blocked (never throws).
    const missingRegPreview = await previewWorktreePlacement({
        cwd: sepRepo,
        dataDir,
        overrideDir: overrideParent,
        registry: ovrRegistry,
        fsOps: {
            lstatSync: (target) => (target === overrideRoot ? undefined : origLstat(target)),
        },
    });

    assert.equal(missingRegPreview.ok, false);
    assert.equal(missingRegPreview.code, "untrusted-existing-root");

    const eioPreview = await previewWorktreePlacement({
        cwd: sepRepo,
        dataDir,
        overrideDir: overrideParent,
        registry: ovrRegistry,
        fsOps: {
            lstatSync: (target) => {
                if (target === overrideRoot) {
                    throw Object.assign(new Error("EIO"), { code: "EIO" });
                }

                return origLstat(target);
            },
        },
    });

    assert.equal(eioPreview.ok, false);
    assert.equal(eioPreview.status, "blocked");

    // 4. Impossible bavail > blocks rejected; win32 //server/share UNC rejected; equal serials C: vs D: distinct.
    assert.equal(
        readVolumeInfo(dataDir, {
            statfsSync: () => ({ bsize: 4096n, bavail: (1n << 64n) - 1n, blocks: 524_288n }),
        }),
        undefined,
    );
    const winUnc = selectWorktreeRoot({
        dataDir: "C:\\data",
        project: {
            mainCheckout: "D:\\repo",
            sourceTop: "D:\\repo",
            commonDir: "D:\\repo\\.git",
            isLinkedWorktree: false,
        },
        overrideDir: "//server/share",
        fsOps: {
            platform: "win32",
            realpathSync: (p) => p,
            lstatSync: () => origLstat(dataDir),
            statfsSync: () => ({ bsize: 4096n, bavail: 500_000n, blocks: 1_000_000n }),
        },
    });

    assert.equal(winUnc.ok, false);
    assert.equal(winUnc.code, "override-invalid");

    const winVolC = readVolumeInfo("C:\\data\\worktrees", {
        platform: "win32",
        lstatSync: () => origLstat(dataDir),
        statfsSync: () => ({ bsize: 4096n, bavail: 500_000n, blocks: 1_000_000n }),
    });
    const winVolD = readVolumeInfo("D:\\repo", {
        platform: "win32",
        lstatSync: () => origLstat(dataDir),
        statfsSync: () => ({ bsize: 4096n, bavail: 500_000n, blocks: 1_000_000n }),
    });

    assert.ok(winVolC !== undefined && winVolD !== undefined);
    assert.notEqual(winVolC.volumeKey, winVolD.volumeKey);

    // 5. Pre-aborted signal and maxTrackedFiles cap both fail closed (no TDZ error, no lower-bound ready).
    const aborted = new AbortController();

    aborted.abort();
    const abortedPreview = await previewWorktreePlacement({
        cwd: sepRepo,
        dataDir,
        estimateOptions: { signal: aborted.signal },
    });

    assert.equal(abortedPreview.ok, false);
    assert.equal(abortedPreview.status, "blocked");

    const cappedPreview = await previewWorktreePlacement({
        cwd: sepRepo,
        dataDir,
        estimateOptions: { maxTrackedFiles: 0 },
    });

    assert.equal(cappedPreview.ok, false);
    assert.equal(cappedPreview.code, "estimate-failed");
});

test("remote workspaces, non-git folders, and repos without commits return explicit non-ready statuses", async (t) => {
    const sandbox = makeTempDir(t, tmpdir(), "pp-wt-edge-");
    const dataDir = join(sandbox, "data");
    const plain = join(sandbox, "plain");
    const emptyRepo = join(sandbox, "empty-repo");

    mkdirSync(join(dataDir, "worktrees"), { recursive: true });
    mkdirSync(plain, { recursive: true });
    mkdirSync(emptyRepo, { recursive: true });
    gitIn(emptyRepo, "init", "-q");

    const remote = await previewWorktreePlacement({ cwd: "ssh://host/work/app", dataDir });
    const notRepo = await previewWorktreePlacement({ cwd: plain, dataDir });
    const noCommits = await previewWorktreePlacement({ cwd: emptyRepo, dataDir });

    assert.equal(remote.ok, false);
    assert.equal(remote.status, "remote");
    assert.equal(remote.code, "remote-workspace");

    assert.equal(notRepo.ok, false);
    assert.equal(notRepo.status, "not-repo");
    assert.equal(notRepo.code, "not-git-repo");

    assert.equal(noCommits.ok, false);
    assert.equal(noCommits.status, "no-commits");
    assert.equal(noCommits.code, "no-commits");

    // Real read-only parent check on Unix (skip if running as root where chmod 0555 stays writable)
    if (
        process.platform !== "win32" &&
        typeof process.getuid === "function" &&
        process.getuid() !== 0
    ) {
        const lockedParent = join(sandbox, "locked");
        const lockedRepo = initRepo(join(lockedParent, "repo"));

        chmodSync(lockedParent, 0o555);

        try {
            const resolved = await resolveWorktreeProject(lockedRepo);

            assert.equal(resolved.ok, true);
            const origLstat = (target: string) =>
                lstatSync(target, { bigint: true, throwIfNoEntry: false });
            const sel = selectWorktreeRoot({
                dataDir,
                project: resolved.project,
                fsOps: {
                    lstatSync: (target) => {
                        const stat = origLstat(target);

                        if (stat === undefined) {
                            return undefined;
                        }

                        // Put lockedParent + lockedRepo on dev 5001 so it cannot climb into sandbox (dev 5002).
                        const dev = target.startsWith(lockedParent) ? 5001n : 5002n;

                        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
                            dev,
                        });
                    },
                },
            });

            assert.equal(sel.ok, false);
            assert.equal(sel.code, "root-not-writable");
        } finally {
            chmodSync(lockedParent, 0o755);
        }
    }
});

test("estimateWorktreeBytes propagates lstat EIO on modified, untracked, and include files while preserving deleted tracked files", async (t) => {
    const sandbox = makeTempDir(t, tmpdir(), "pp-wt-eio-");
    const dataDir = join(sandbox, "data");

    mkdirSync(join(dataDir, "worktrees"), { recursive: true });
    const repo = initRepo(join(sandbox, "repo"), {
        "a.bin": Buffer.alloc(64 * 1024, 1),
        "b.bin": Buffer.alloc(4 * 1024, 2),
        "deleted.txt": "gone later\n",
        ".gitignore": "env.local\n",
        ".worktreeinclude": "env.local\n",
    });

    writeFileSync(join(repo, "b.bin"), Buffer.alloc(64 * 1024, 3));
    writeFileSync(join(repo, "untracked.bin"), Buffer.alloc(64 * 1024, 4));
    writeFileSync(join(repo, "env.local"), Buffer.alloc(32 * 1024, 5));
    unlinkSync(join(repo, "deleted.txt"));

    // Baseline succeeds with deleted tracked file ignored cleanly.
    const okPreview = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        fsOps: makeFakeSpaceFs(2 * 1024 * 1024 * 1024),
    });

    assert.equal(okPreview.ok, true);
    assert.equal(okPreview.status, "ready");
    assert.ok(okPreview.space!.breakdown.modifiedBytes > 0);
    assert.ok(okPreview.space!.breakdown.untrackedBytes > 0);
    assert.ok(okPreview.space!.breakdown.includeBytes > 0);

    const eioFor = (name: string) => async (target: string) => {
        if (target.endsWith(name)) {
            throw Object.assign(new Error(`EIO: i/o error, lstat '${target}'`), { code: "EIO" });
        }

        return lstat(target);
    };

    for (const failingFile of ["b.bin", "untracked.bin", "env.local"]) {
        const blocked = await previewWorktreePlacement({
            cwd: repo,
            dataDir,
            fsOps: makeFakeSpaceFs(2 * 1024 * 1024 * 1024),
            estimateOptions: { lstat: eioFor(failingFile) },
        });

        assert.equal(blocked.ok, false, `expected EIO on ${failingFile} to block`);
        assert.equal(blocked.status, "blocked");
        assert.equal(blocked.code, "estimate-failed");
    }
});
