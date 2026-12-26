import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
    alignToBlock,
    estimateWorktreeBytes,
    externalWorktreeRootName,
    MIN_HEADROOM_BYTES,
    previewWorktreePlacement,
    readVolumeInfo,
    requiredHeadroomBytes,
    resolveWorktreeProject,
    selectWorktreeRoot,
    verifyExternalWorktreeRoot,
    WORKTREE_ROOT_MARKER,
    WORKTREE_ROOT_REGISTRY,
    WorktreeEstimateTimeoutError,
    WorktreeSpaceLedger,
    type WorktreeStorageFsOps,
} from "../src/server/worktree-storage.ts";
import {
    canEnforcePosixPermissions,
    createRegisteredRootFixture,
    findSeparateDeviceParent,
    gitIn,
    initWorktreeRepo,
    makeFakeDevLstat,
    makeFakeSpaceFs,
    makeTempDir,
    rawLstat,
} from "./worktree-helpers.ts";

const DEFAULT_FILES = { "README.md": "hello\n", "sub/app.ts": "export const x = 1;\n" };
const initRepo = (dir: string, files: Record<string, string | Buffer> = DEFAULT_FILES) =>
    initWorktreeRepo(dir, files);

function makeStorageSandbox(t: TestContext, prefix: string) {
    const sandbox = makeTempDir(t, prefix);
    const dataDir = join(sandbox, "data");
    const worktreesDir = join(dataDir, "worktrees");

    mkdirSync(worktreesDir, { recursive: true });

    return { sandbox, dataDir, worktreesDir };
}

function assertRejected(
    res: { ok: boolean; code?: string; status?: string },
    code: string,
    status?: string,
): void {
    assert.equal(res.ok, false);
    assert.equal(res.code, code);

    if (status !== undefined) {
        assert.equal(res.status, status);
    }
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

test("same-volume repo reuses <dataDir>/worktrees without creating new directories", async (t) => {
    const { sandbox, dataDir, worktreesDir } = makeStorageSandbox(t, "pp-wt-same-");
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
    const {
        sandbox: profileBase,
        dataDir,
        worktreesDir: dataWorktrees,
    } = makeStorageSandbox(t, "pp-wt-prof-");

    if (otherParent !== undefined) {
        const projectBase = makeTempDir(t, "pp-wt-proj-", otherParent);
        const repo = initRepo(join(projectBase, "repo"));
        const expectedRoot = join(projectBase, externalWorktreeRootName(dataDir));

        const assertProjectVolume = (
            preview: Awaited<ReturnType<typeof previewWorktreePlacement>>,
        ) => {
            assert.equal(preview.ok, true);
            assert.equal(preview.placement?.mode, "project-volume");
            assert.equal(preview.placement?.rootPath, expectedRoot);
            assert.equal(preview.placement?.projectRoot, repo);
        };

        const direct = await previewWorktreePlacement({ cwd: join(repo, "sub"), dataDir });

        assertProjectVolume(direct);
        assert.equal(direct.placement?.exists, false);
        assert.equal(direct.placement?.sameVolumeAsProject, true);
        assert.equal(existsSync(expectedRoot), false, "preview must be strictly read-only");

        const repoLink = join(profileBase, "repo-alias");

        symlinkSync(repo, repoLink);
        assertProjectVolume(
            await previewWorktreePlacement({ cwd: join(repoLink, "sub"), dataDir }),
        );

        const legacyWt = join(dataWorktrees, "legacy-111111");
        const secondWt = join(dataWorktrees, "legacy-222222");

        gitIn(repo, "worktree", "add", "-q", "-b", "pocket/legacy-111111", legacyWt, "HEAD");
        gitIn(legacyWt, "worktree", "add", "-q", "-b", "pocket/legacy-222222", secondWt, "HEAD");
        assertProjectVolume(
            await previewWorktreePlacement({ cwd: join(legacyWt, "sub"), dataDir }),
        );
        assertProjectVolume(
            await previewWorktreePlacement({ cwd: join(secondWt, "sub"), dataDir }),
        );

        const otherProfile = join(profileBase, "data-b");

        mkdirSync(join(otherProfile, "worktrees"), { recursive: true });
        const secondProfile = await previewWorktreePlacement({ cwd: repo, dataDir: otherProfile });

        assert.equal(secondProfile.ok, true);
        assert.notEqual(secondProfile.placement?.rootPath, expectedRoot);
        assert.equal(dirname(secondProfile.placement!.rootPath), projectBase);
    } else {
        // Fallback when test host has only one filesystem: simulate distinct dev IDs cleanly.
        const projectBase = makeTempDir(t, "pp-wt-sim-");
        const repo = initRepo(join(projectBase, "repo"));
        const resolved = await resolveWorktreeProject(repo);

        assert.equal(resolved.ok, true);
        const selection = selectWorktreeRoot({
            dataDir,
            project: resolved.project,
            fsOps: {
                lstatSync: makeFakeDevLstat((target) =>
                    target.startsWith(projectBase) ? 9001n : 9002n,
                ),
            },
        });

        assert.equal(selection.ok, true);
        assert.equal(selection.mode, "project-volume");
        assert.equal(selection.rootPath, join(projectBase, externalWorktreeRootName(dataDir)));
    }
});

test("enclosing git repo is skipped so worktree root never lands inside any git tree", async (t) => {
    const { sandbox, dataDir } = makeStorageSandbox(t, "pp-wt-nest-");
    const outer = initRepo(join(sandbox, "outer"));
    const inner = initRepo(join(outer, "packages", "inner"));
    const resolved = await resolveWorktreeProject(inner);

    assert.equal(resolved.ok, true);
    const selection = selectWorktreeRoot({
        dataDir,
        project: resolved.project,
        fsOps: {
            // Force project tree + sandbox onto dev 7001 and dataDir onto dev 7002.
            lstatSync: makeFakeDevLstat((target) => (target.startsWith(dataDir) ? 7002n : 7001n)),
        },
    });

    assert.equal(selection.ok, true);
    assert.equal(selection.mode, "project-volume");
    assert.equal(selection.parentPath, sandbox);
    assert.equal(selection.rootPath, join(sandbox, externalWorktreeRootName(dataDir)));

    const nestedData = join(outer, "data");
    const nestedWt = join(nestedData, "worktrees");

    mkdirSync(nestedWt, { recursive: true });
    const nested = await previewWorktreePlacement({ cwd: inner, dataDir: nestedData });

    assert.equal(nested.ok, true);
    assert.equal(nested.placement?.mode, "project-volume");
    assert.equal(nested.placement?.rootPath, join(sandbox, externalWorktreeRootName(nestedData)));
    assertRejected(
        await previewWorktreePlacement({ cwd: inner, dataDir: nestedData, overrideDir: nestedWt }),
        "override-overlap",
        "blocked",
    );
});

test("mount-point boundary and non-writable parent fail closed with guidance and never fall back to dataDir", async (t) => {
    const { sandbox, dataDir } = makeStorageSandbox(t, "pp-wt-mount-");
    const repo = initRepo(join(sandbox, "mounted-repo"));
    const resolved = await resolveWorktreeProject(repo);

    assert.equal(resolved.ok, true);

    // Repo itself is a mount point (dev 8001), parent `sandbox` and `dataDir` are on dev 8002.
    const mountBlocked = selectWorktreeRoot({
        dataDir,
        project: resolved.project,
        fsOps: {
            lstatSync: makeFakeDevLstat((target) =>
                target === repo || target.startsWith(repo + "/") ? 8001n : 8002n,
            ),
        },
    });

    assertRejected(mountBlocked, "no-safe-volume-root");
    assert.ok(!mountBlocked.ok && mountBlocked.guidance.some((l) => l.includes("--worktrees")));
    assert.ok(
        !mountBlocked.ok && mountBlocked.guidance.some((l) => l.includes("without a worktree")),
    );

    assertRejected(
        selectWorktreeRoot({
            dataDir,
            project: resolved.project,
            fsOps: {
                lstatSync: makeFakeDevLstat((target) =>
                    target.startsWith(dataDir) ? 8002n : 8001n,
                ),
                accessWritableSync: () => false,
            },
        }),
        "root-not-writable",
    );
});

test("never adopts unknown existing folders and verifies registered roots with marker and identity", async (t) => {
    const { sandbox, dataDir } = makeStorageSandbox(t, "pp-wt-trust-");
    const projectParent = join(sandbox, "vol");

    mkdirSync(projectParent, { recursive: true });
    const repo = initRepo(join(projectParent, "repo"));
    const resolved = await resolveWorktreeProject(repo);

    assert.equal(resolved.ok, true);
    const rootPath = join(projectParent, externalWorktreeRootName(dataDir));
    const crossDevFs: WorktreeStorageFsOps = {
        lstatSync: makeFakeDevLstat((target) => (target.startsWith(projectParent) ? 6001n : 6002n)),
    };

    mkdirSync(rootPath, { mode: 0o700 });
    writeFileSync(join(rootPath, "user-file.txt"), "keep me\n");
    assertRejected(
        selectWorktreeRoot({
            dataDir,
            project: resolved.project,
            registry: null,
            fsOps: crossDevFs,
        }),
        "untrusted-existing-root",
    );

    const { marker, record, registry } = createRegisteredRootFixture(
        dataDir,
        rootPath,
        "project-volume",
        6001n,
    );
    const accepted = selectWorktreeRoot({
        dataDir,
        project: resolved.project,
        registry,
        fsOps: crossDevFs,
    });

    assert.equal(accepted.ok, true);
    assert.equal(accepted.exists, true);
    assert.equal(accepted.rootPath, rootPath);

    const moved = `${rootPath}.old`;

    renameSync(rootPath, moved);
    mkdirSync(rootPath, { mode: 0o700 });
    writeFileSync(join(rootPath, WORKTREE_ROOT_MARKER), JSON.stringify(marker), { mode: 0o600 });
    assertRejected(verifyExternalWorktreeRoot(rootPath, dataDir, record, crossDevFs), "changed");

    rmSync(rootPath, { recursive: true, force: true });
    renameSync(moved, rootPath);
    writeFileSync(
        join(rootPath, WORKTREE_ROOT_MARKER),
        JSON.stringify({ ...marker, token: "f".repeat(64) }),
        { mode: 0o600 },
    );
    assertRejected(verifyExternalWorktreeRoot(rootPath, dataDir, record, crossDevFs), "untrusted");
});

test("explicit launch-time override isolates under profile leaf and rejects unsafe overrides", async (t) => {
    const { sandbox, dataDir } = makeStorageSandbox(t, "pp-wt-ovr-");
    const overrideDir = join(sandbox, "custom-worktrees");

    mkdirSync(overrideDir, { recursive: true });
    const repo = initRepo(join(sandbox, "repo"));
    const expectedTag = externalWorktreeRootName(dataDir);

    const preview = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        overrideDir: `${overrideDir}/`,
    });

    assert.equal(preview.ok, true);
    assert.equal(preview.placement?.mode, "override");
    assert.equal(preview.placement?.rootPath, join(overrideDir, expectedTag));
    assert.equal(preview.placement?.exists, false);

    const sharedParent = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        overrideDir: sandbox,
    });

    assert.equal(sharedParent.ok, true);
    assert.equal(sharedParent.placement?.mode, "override");
    assert.equal(sharedParent.placement?.rootPath, join(sandbox, expectedTag));

    const linkOverride = join(sandbox, "link-override");

    symlinkSync(overrideDir, linkOverride);

    for (const [badOverride, expectedCode] of [
        [linkOverride, "override-invalid"],
        [dataDir, "override-overlap"],
        [join(repo, "sub"), "override-overlap"],
        [join(sandbox, "does-not-exist"), "override-unavailable"],
    ] as const) {
        assertRejected(
            await previewWorktreePlacement({ cwd: repo, dataDir, overrideDir: badOverride }),
            expectedCode,
        );
    }
});

test("capacity estimate counts tracked, modified growth, untracked, and .worktreeinclude files without writing git objects", async (t) => {
    const { sandbox } = makeStorageSandbox(t, "pp-wt-cap-");
    const repo = initRepo(join(sandbox, "repo"), {
        "a.bin": Buffer.alloc(10_000, 1),
        ".gitignore": "node_modules/\nsecret.bin\n",
        ".worktreeinclude": "node_modules\nsecret.bin\n",
    });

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
    const { sandbox, dataDir } = makeStorageSandbox(t, "pp-wt-space-");
    const repo = initRepo(join(sandbox, "repo"), {
        "payload.bin": Buffer.alloc(2 * 1024 * 1024, 7),
    });

    const low = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        fsOps: makeFakeSpaceFs(100 * 1024 * 1024),
    });

    assertRejected(low, "insufficient-space", "low-space");
    assert.ok(low.space!.requiredBytes >= MIN_HEADROOM_BYTES);
    assert.ok((low.guidance?.length ?? 0) > 0);

    const tight = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        fsOps: makeFakeSpaceFs(400 * 1024 * 1024),
    });

    assert.equal(tight.ok, true);
    assert.equal(tight.status, "ready");
    assert.equal(tight.space?.lowSpaceWarning, true);

    assertRejected(
        await previewWorktreePlacement({
            cwd: repo,
            dataDir,
            fsOps: { statfsSync: () => undefined },
        }),
        "unverified-volume",
        "blocked",
    );

    const ledger = new WorktreeSpaceLedger();
    const vol = readVolumeInfo(dataDir)!;
    const estBytes = 200 * 1024 * 1024;
    const reserveReq = {
        volumeKey: vol.volumeKey,
        availableBytes: 600 * 1024 * 1024,
        estimatedBytes: estBytes,
    };
    const first = ledger.tryReserve(reserveReq);

    assert.equal(first.ok, true);
    // 200 MiB * 1.25 = 250 MiB reserved -> 350 MiB left < 200 MiB + 256 MiB headroom = 456 MiB required.
    assert.equal(ledger.reservedBytes(vol.volumeKey), 250 * 1024 * 1024);

    const second = ledger.tryReserve(reserveReq);

    assert.equal(second.ok, false);
    assert.equal(second.effectiveAvailableBytes, 350 * 1024 * 1024);
    assert.equal(second.requiredBytes, estBytes + requiredHeadroomBytes(estBytes));

    const duringFlight = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        ledger,
        fsOps: makeFakeSpaceFs(300 * 1024 * 1024),
    });

    assert.equal(duringFlight.ok, false);
    assert.equal(duringFlight.status, "low-space");
    assert.equal(duringFlight.space?.inFlightReservedBytes, 250 * 1024 * 1024);

    first.release();
    first.release();
    assert.equal(ledger.reservedBytes(vol.volumeKey), 0);

    const retry = ledger.tryReserve(reserveReq);

    assert.equal(retry.ok, true);
    retry.release();
});

test("Stage 1 safety fixes: separate-git-dir, sibling forks under override, missing/EIO registered root, win32/UNC, BAD blob, abort, and non-owner guard", async (t) => {
    const { sandbox, dataDir, worktreesDir: dataWorktrees } = makeStorageSandbox(t, "pp-wt-s1fix-");

    const projParent = join(sandbox, "proj92");
    const sepRepo = initWorktreeRepo(
        join(projParent, "repo"),
        { "a.txt": "hello\n" },
        { separateGitDir: join(sandbox, "meta.git") },
    );

    const sepDevFs: WorktreeStorageFsOps = {
        lstatSync: makeFakeDevLstat((target) => (target.startsWith(projParent) ? 92n : 57n)),
        statfsSync: () => ({ bsize: 4096n, bavail: 500_000n, blocks: 1_000_000n }),
    };
    const sepPreview = await previewWorktreePlacement({ cwd: sepRepo, dataDir, fsOps: sepDevFs });

    assert.equal(sepPreview.ok, true);
    assert.equal(sepPreview.placement?.mode, "project-volume");
    assert.equal(sepPreview.placement?.volumeKey, "dev:92");
    assert.equal(sepPreview.placement?.projectRoot, sepRepo);

    assertRejected(
        await previewWorktreePlacement({
            cwd: sepRepo,
            dataDir,
            allowCreateExternalRoot: false,
            fsOps: sepDevFs,
        }),
        "owner-required-for-new-root",
    );

    const sepLinked = join(sandbox, "sep-linked");

    gitIn(sepRepo, "worktree", "add", "-q", "-b", "pocket/sep-linked", sepLinked, "HEAD");
    assertRejected(
        await previewWorktreePlacement({ cwd: sepLinked, dataDir, fsOps: sepDevFs }),
        "git-error",
    );

    const normalRepo = initRepo(join(sandbox, "normal-repo"));
    const overrideParent = join(sandbox, "ovr");
    const overrideRoot = join(overrideParent, externalWorktreeRootName(dataDir));
    const { registry: ovrRegistry } = createRegisteredRootFixture(
        dataDir,
        overrideRoot,
        "override",
    );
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

    const legacyChild = join(dataWorktrees, "wt-legacy-same");

    gitIn(normalRepo, "worktree", "add", "-q", "-b", "pocket/wt-legacy-same", legacyChild, "HEAD");
    const sameLegacyPreview = await previewWorktreePlacement({ cwd: legacyChild, dataDir });

    assert.equal(sameLegacyPreview.ok, true);
    assert.equal(sameLegacyPreview.placement?.mode, "data-dir");
    assert.equal(sameLegacyPreview.placement?.rootPath, dataWorktrees);

    assertRejected(
        await previewWorktreePlacement({
            cwd: sepRepo,
            dataDir,
            overrideDir: overrideParent,
            registry: ovrRegistry,
            fsOps: {
                lstatSync: (target) => (target === overrideRoot ? undefined : rawLstat(target)),
            },
        }),
        "untrusted-existing-root",
    );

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

                return rawLstat(target);
            },
        },
    });

    assert.equal(eioPreview.ok, false);
    assert.equal(eioPreview.status, "blocked");

    assert.equal(
        readVolumeInfo(dataDir, {
            statfsSync: () => ({ bsize: 4096n, bavail: (1n << 64n) - 1n, blocks: 524_288n }),
        }),
        undefined,
    );
    const winFs: WorktreeStorageFsOps = {
        platform: "win32",
        realpathSync: (p) => p,
        lstatSync: () => rawLstat(dataDir),
        statfsSync: () => ({ bsize: 4096n, bavail: 500_000n, blocks: 1_000_000n }),
    };

    assertRejected(
        selectWorktreeRoot({
            dataDir: "C:\\data",
            project: {
                mainCheckout: "D:\\repo",
                sourceTop: "D:\\repo",
                commonDir: "D:\\repo\\.git",
                isLinkedWorktree: false,
            },
            overrideDir: "//server/share",
            fsOps: winFs,
        }),
        "override-invalid",
    );

    const winVolC = readVolumeInfo("C:\\data\\worktrees", winFs);
    const winVolD = readVolumeInfo("D:\\repo", winFs);

    assert.ok(winVolC !== undefined && winVolD !== undefined);
    assert.notEqual(winVolC.volumeKey, winVolD.volumeKey);

    const aborted = new AbortController();

    aborted.abort();
    const abortedPreview = await previewWorktreePlacement({
        cwd: sepRepo,
        dataDir,
        estimateOptions: { signal: aborted.signal },
    });

    assert.equal(abortedPreview.ok, false);
    assert.equal(abortedPreview.status, "blocked");
    assertRejected(
        await previewWorktreePlacement({
            cwd: sepRepo,
            dataDir,
            estimateOptions: { maxTrackedFiles: 0 },
        }),
        "estimate-failed",
    );
});

test("remote workspaces, non-git folders, and repos without commits return explicit non-ready statuses", async (t) => {
    const { sandbox, dataDir } = makeStorageSandbox(t, "pp-wt-edge-");
    const plain = join(sandbox, "plain");
    const emptyRepo = join(sandbox, "empty-repo");

    mkdirSync(plain, { recursive: true });
    mkdirSync(emptyRepo, { recursive: true });
    gitIn(emptyRepo, "init", "-q");

    for (const [cwd, status, code] of [
        ["ssh://host/work/app", "remote", "remote-workspace"],
        [plain, "not-repo", "not-git-repo"],
        [emptyRepo, "no-commits", "no-commits"],
    ] as const) {
        assertRejected(await previewWorktreePlacement({ cwd, dataDir }), code, status);
    }

    // Git that has no time to answer does not make a repository a plain folder.
    const path = process.env.PATH;

    // A fast machine can answer within any limit, so git is a slow one here. Starting it is slow enough on Windows.
    if (process.platform !== "win32") {
        const bin = join(sandbox, "slow-bin");

        mkdirSync(bin);
        writeFileSync(join(bin, "git"), "#!/bin/sh\nexec sleep 10\n", { mode: 0o755 });
        process.env.PATH = `${bin}:${path ?? ""}`;
    }

    try {
        assertRejected(
            await resolveWorktreeProject(emptyRepo, { timeoutMs: 1 }),
            "git-error",
            "blocked",
        );
    } finally {
        process.env.PATH = path;
    }

    // Real read-only parent check on Unix (skip if running as root where chmod 0555 stays writable)
    if (canEnforcePosixPermissions()) {
        const lockedParent = join(sandbox, "locked");
        const lockedRepo = initRepo(join(lockedParent, "repo"));

        chmodSync(lockedParent, 0o555);

        try {
            const resolved = await resolveWorktreeProject(lockedRepo);

            assert.equal(resolved.ok, true);
            assertRejected(
                selectWorktreeRoot({
                    dataDir,
                    project: resolved.project,
                    fsOps: {
                        // Put lockedParent + lockedRepo on dev 5001 so it cannot climb into sandbox (dev 5002).
                        lstatSync: makeFakeDevLstat((target) =>
                            target.startsWith(lockedParent) ? 5001n : 5002n,
                        ),
                    },
                }),
                "root-not-writable",
            );
        } finally {
            chmodSync(lockedParent, 0o755);
        }
    }
});

test("estimateWorktreeBytes propagates lstat EIO on modified, untracked, and include files while preserving deleted tracked files", async (t) => {
    const { sandbox, dataDir } = makeStorageSandbox(t, "pp-wt-eio-");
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

    const fsOps = makeFakeSpaceFs(2 * 1024 * 1024 * 1024);

    const okPreview = await previewWorktreePlacement({ cwd: repo, dataDir, fsOps });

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
        assertRejected(
            await previewWorktreePlacement({
                cwd: repo,
                dataDir,
                fsOps,
                estimateOptions: { lstat: eioFor(failingFile) },
            }),
            "estimate-failed",
            "blocked",
        );
    }
});

test("git size-estimation timeout stays ready without space metrics in preview", async (t) => {
    const { sandbox, dataDir } = makeStorageSandbox(t, "pp-wt-est-to-");
    const repo = initRepo(join(sandbox, "repo"));
    const timedOut = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        estimateOptions: { timeoutMs: 0 },
    });

    assert.equal(timedOut.ok, true);
    assert.equal(timedOut.status, "ready");
    assert.equal(timedOut.space, undefined);
    assert.equal(timedOut.placement?.mode, "data-dir");
    const timedOutFull = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        fsOps: makeFakeSpaceFs(0),
        estimateOptions: { timeoutMs: 0 },
    });

    assertRejected(timedOutFull, "insufficient-space", "low-space");
    assert.equal(timedOutFull.space, undefined);
    await assert.rejects(
        estimateWorktreeBytes({ sourceTop: repo }, { timeoutMs: 0 }),
        WorktreeEstimateTimeoutError,
    );
});
