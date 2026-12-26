import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { DeletedDoc } from "../src/server/docs.ts";
import { filePolicy } from "../src/server/file-policy.ts";
import { ManagedStorage } from "../src/server/managed-storage.ts";
import {
    externalWorktreeRootName,
    MAX_MANAGED_WORKTREE_ROOTS,
    MAX_REGISTRY_BYTES,
    pendingWorktreeStem,
    previewWorktreePlacement,
    WORKTREE_ROOT_MARKER,
    WORKTREE_ROOT_REGISTRY,
} from "../src/server/worktree-storage.ts";
import { context, openApp, owner, scriptedModel } from "./helpers.ts";
import {
    canEnforcePosixPermissions,
    commitSessionMeta,
    findSeparateDeviceParent,
    gitIn,
    initWorktreeRepo,
    makeFakeDevLstat,
    makeTempDir,
    rawLstat,
} from "./worktree-helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const separateParent = () => findSeparateDeviceParent() ?? tmpdir();
const initRepo = (dir: string) =>
    initWorktreeRepo(dir, {
        "sub/app.ts": "export const v = 1;\n",
        ".gitignore": "cache.ignored\n",
    });

function makeStorageDir(t: TestContext, prefix: string) {
    const base = makeTempDir(t, prefix);
    const dataDir = join(base, "data");

    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    return { base, dataDir, storage: new ManagedStorage(dataDir) };
}

function crossVolumePreviewFs(extParent: string, dataDir: string) {
    const extDev = rawLstat(extParent)!.dev;
    const dataDev = rawLstat(dataDir)!.dev;

    if (extDev !== dataDev) {
        return undefined;
    }

    const prefix = `${extParent}${sep}`;

    return {
        lstatSync: makeFakeDevLstat((target) =>
            target === extParent || target.startsWith(prefix) ? extDev : dataDev + 1n,
        ),
    };
}

async function pinChild(storage: ManagedStorage, rootPath: string, name = "wt-a") {
    const child = join(rootPath, name);

    mkdirSync(child, { mode: 0o700 });
    await storage.look(child);
    storage.recordWorktree(child);
    const proof = storage.captureWorktree(child);

    assert.equal(proof.state, "verified");

    return { child, proof };
}

test("ManagedStorage registers external roots, isolates v1/v2 proofs, defers missing roots, and protects unreadable registry", async (t) => {
    const { dataDir, storage } = makeStorageDir(t, "pp-ms-prof-");
    const extParent = makeTempDir(t, "pp-ms-ext-", separateParent());
    const rootPath = join(extParent, externalWorktreeRootName(storage.canonicalDataDir));

    await assert.rejects(
        () =>
            storage.ensureExternalWorktreeRoot({
                rootPath,
                kind: "project-volume",
                allowCreate: false,
            }),
        /Only the owner/,
    );
    assert.equal(existsSync(rootPath), false);

    assert.equal(
        await storage.ensureExternalWorktreeRoot({ rootPath, kind: "project-volume" }),
        rootPath,
    );
    assert.equal(existsSync(join(rootPath, WORKTREE_ROOT_MARKER)), true);
    const { child, proof: v2Proof } = await pinChild(storage, rootPath);

    assert.equal(storage.worktreeFolder(child), child);
    assert.equal(v2Proof.version, 2);

    const builtInChild = join(dataDir, "worktrees", "wt-a");
    const v1Proof = storage.captureWorktree(builtInChild);

    assert.equal(v1Proof.state, "absent");
    assert.equal(v1Proof.version, 1);

    const restarted = new ManagedStorage(dataDir);

    // Its disk was not looked at yet: nothing of it counts as there, or as gone.
    assert.equal(restarted.worktreeRootState(child)?.reason, "This disk does not answer.");
    assert.throws(() => restarted.worktreeFolder(child));
    assert.equal(restarted.captureWorktree(child).state, "unknown");
    await restarted.look(child);

    assert.equal(restarted.verifiedWorktreeFolder(child, v2Proof), child);
    assert.throws(() => restarted.verifiedWorktreeFolder(child, v1Proof), /expected/);
    assert.throws(() => restarted.verifiedWorktreeFolder(builtInChild, v2Proof), /expected/);

    const parked = `${rootPath}.offline`;

    renameSync(rootPath, parked);
    const offline = new ManagedStorage(dataDir);

    await offline.look();

    assert.equal(offline.worktreeRoots().find((r) => r.path === rootPath)?.state, "unavailable");
    assert.throws(() => offline.worktreeFolder(child), /unavailable|offline|expected/i);
    await assert.rejects(
        () => offline.ensureExternalWorktreeRoot({ rootPath, kind: "project-volume" }),
        /not present|unavailable|changed/i,
    );

    mkdirSync(rootPath, { mode: 0o700 });
    const replaced = new ManagedStorage(dataDir);

    await replaced.look(child);

    assert.equal(replaced.worktreeRoots().find((r) => r.path === rootPath)?.state, "untrusted");
    assert.throws(() => replaced.verifiedWorktreeFolder(child, v2Proof), /expected/);
    rmSync(rootPath, { recursive: true, force: true });

    renameSync(parked, rootPath);
    const back = new ManagedStorage(dataDir);

    await back.look(child);
    assert.equal(back.verifiedWorktreeFolder(child, v2Proof), child);

    writeFileSync(join(dataDir, WORKTREE_ROOT_REGISTRY), "{corrupt", { mode: 0o600 });
    const brokenReg = new ManagedStorage(dataDir);
    const secondParent = makeTempDir(t, "pp-ms-ext2-", extParent);

    await assert.rejects(
        () =>
            brokenReg.ensureExternalWorktreeRoot({
                rootPath: join(secondParent, externalWorktreeRootName(brokenReg.canonicalDataDir)),
                kind: "override",
            }),
        /refusing to overwrite/i,
    );
});

test("multi-root lifecycle: inventory, duplicate-basename pending/recovery, offline deferral, and manual vs auto cleanup policies", async (t) => {
    const profileBase = makeTempDir(t, "pp-lc-prof-");
    const projectBase = makeTempDir(t, "pp-lc-proj-", separateParent());
    const dataDir = join(profileBase, "data");
    const repo = initRepo(join(projectBase, "repo"));
    const head = gitIn(repo, "rev-parse", "HEAD");
    const commonDir = realpathSync.native(join(repo, ".git"));

    let app = await openApp(scriptedModel(), dataDir);

    t.after(async () => {
        await app?.close();
    });

    const extRoot = await app.managedStorage.ensureExternalWorktreeRoot({
        rootPath: join(projectBase, externalWorktreeRootName(app.canonicalDataDir)),
        kind: "project-volume",
    });
    const defaultRoot = app.managedStorage.root("worktrees");
    const pendingDir = join(dataDir, "worktree-pending");

    const addManagedWorktree = async (root: string, name: string) => {
        const wtPath = join(root, name);
        const branch = `pocket/${name}`;

        gitIn(repo, "worktree", "add", "-q", "-b", branch, wtPath, head);
        await app.managedStorage.look(wtPath);
        app.managedStorage.recordWorktree(wtPath);

        return { path: wtPath, branch, source: join(repo, "sub"), base: head, gitDir: commonDir };
    };

    const writePendingWorktree = (wtPath: string, branch: string) => {
        gitIn(repo, "worktree", "add", "-q", "-b", branch, wtPath, head);
        mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
        const pendingFile = join(pendingDir, `${pendingWorktreeStem(wtPath, defaultRoot)}.json`);

        writeFileSync(
            pendingFile,
            JSON.stringify({ path: wtPath, branch, source: repo, base: head, gitDir: commonDir }),
        );

        return pendingFile;
    };

    const attachSession = async (
        title: string,
        wt: Awaited<ReturnType<typeof addManagedWorktree>>,
        options: { archived?: boolean; ageDays?: number } = {},
    ): Promise<ConversationId> => {
        const { id } = await app.commands.createSession(owner(app), {
            cwd: join(wt.path, "sub"),
            title,
        });

        await commitSessionMeta(app, context, id, (meta) => {
            meta.worktree = wt;

            if (options.archived) {
                meta.archived = true;
            }

            if (options.ageDays !== undefined) {
                meta.updatedAt = Date.now() - options.ageDays * DAY_MS;
            }
        });

        return id;
    };

    const dupDefault = await addManagedWorktree(defaultRoot, "dup-111111");
    const dupDefaultId = await attachSession("Built-in dup", dupDefault, { archived: true });
    const dupExtPath = join(extRoot, "dup-111111");
    const extPendingFile = writePendingWorktree(dupExtPath, "pocket/dup-ext-111111");

    const policyWt = await addManagedWorktree(extRoot, "policy-222222");

    writeFileSync(join(policyWt.path, "cache.ignored"), "cache\n");
    gitIn(policyWt.path, "checkout", "-q", "-b", "foreign");
    const policyId = await attachSession("Policy ext", policyWt, { archived: true, ageDays: 45 });

    const idleWt = await addManagedWorktree(extRoot, "idle-333333");
    const idleId = await attachSession("Idle ext", idleWt, { archived: true, ageDays: 45 });

    const removeWt = await addManagedWorktree(extRoot, "remove-444444");
    const removeId = await attachSession("Remove ext", removeWt, { archived: true, ageDays: 5 });

    const activeWt = await addManagedWorktree(extRoot, "active-555555");
    const activeId = await attachSession("Active ext", activeWt);

    const inv = await app.sessionCleanup.worktreeInventory(owner(app).id);

    assert.ok(inv.roots?.some((r) => r.path === extRoot && r.state === "verified"));
    assert.equal(
        inv.folders.some((f) => f.name === WORKTREE_ROOT_MARKER),
        false,
    );
    assert.equal(
        inv.folders.find((f) => f.path === dupDefault.path)?.eligibleForRemoval,
        true,
        "built-in dup must not be blocked by external pending",
    );
    assert.equal(inv.folders.find((f) => f.path === dupExtPath)?.kind, "pending-creation");

    app.sessionCleanup.setAutoWorktreeCleanup(owner(app).id, { enabled: true, idleDays: 30 });
    const autoOutcome = await app.sessionCleanup.runAutoWorktreeCleanup("manual");

    assert.ok(autoOutcome !== null);
    assert.ok(autoOutcome.removed.some((r) => r.sessionId === Number(idleId)));
    assert.equal(existsSync(idleWt.path), false);
    assert.ok(autoOutcome.skipped.some((s) => s.sessionId === Number(policyId)));
    assert.equal(existsSync(policyWt.path), true);

    assert.equal(
        (await app.sessionCleanup.cleanUp(owner(app).id, [Number(policyId)]))[0]?.done,
        true,
    );
    assert.equal(existsSync(policyWt.path), false);
    assert.equal(app.sessionMeta(policyId)?.worktree, undefined);

    assert.equal(
        (await app.sessionCleanup.remove(owner(app).id, [Number(removeId)]))[0]?.done,
        true,
    );
    assert.equal(existsSync(removeWt.path), false);
    const deletedProof = (await app.harness.snapshot(DeletedDoc, context))?.items[String(removeId)]
        ?.folders?.worktree;

    assert.ok(deletedProof !== undefined && deletedProof.state === "verified");
    assert.equal(deletedProof.version, 2);

    rmSync(extPendingFile, { force: true });
    gitIn(repo, "worktree", "remove", "--force", dupExtPath);
    gitIn(repo, "branch", "-D", "pocket/dup-ext-111111");

    const halfPath = join(extRoot, "half-666666");
    const halfPendingFile = writePendingWorktree(halfPath, "pocket/half-666666");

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
    assert.match(
        offlineInv.folders.find((f) => f.path === activeWt.path)?.protectedReason ?? "",
        /unavailable|offline/i,
    );
    assert.ok(
        offlineInv.staleRegistrations.some(
            (s) => s.path === activeWt.path && /restore access instead of pruning/i.test(s.detail),
        ),
    );
    assert.ok(
        offlineInv.folders.some(
            (f) => f.path === dupDefault.path && f.ownership.status === "session",
        ),
    );

    await app.close();
    renameSync(parked, extRoot);
    app = await openApp(scriptedModel(), dataDir);

    assert.equal(existsSync(halfPendingFile), false, "half-made external pending record recovered");
    assert.equal(existsSync(halfPath), false, "half-made external worktree folder removed");
    assert.equal(existsSync(activeWt.path), true, "active external worktree preserved");
    assert.equal(app.sessionMeta(dupDefaultId)?.worktree?.path, dupDefault.path);

    if (canEnforcePosixPermissions()) {
        const deniedParent = join(profileBase, "denied-ovr");

        mkdirSync(deniedParent, { mode: 0o700 });
        const deniedRoot = await app.managedStorage.ensureExternalWorktreeRoot({
            rootPath: join(deniedParent, externalWorktreeRootName(app.canonicalDataDir)),
            kind: "override",
        });
        const deniedWt = await addManagedWorktree(deniedRoot, "denied-777777");

        await attachSession("Denied ext", deniedWt, { archived: true });
        chmodSync(deniedParent, 0o000);

        try {
            const deniedInv = await app.sessionCleanup.worktreeInventory(owner(app).id);
            const deniedFolder = deniedInv.folders.find((f) => f.path === deniedWt.path);

            assert.equal(deniedInv.roots?.find((r) => r.kind === "data-dir")?.state, "verified");
            assert.equal(deniedInv.roots?.find((r) => r.path === deniedRoot)?.state, "untrusted");
            assert.equal(
                deniedInv.folders.find((f) => f.path === dupDefault.path)?.gitState,
                "clean",
            );
            assert.equal(deniedFolder?.kind, "ambiguous");
            assert.equal(deniedFolder?.eligibleForRemoval, false);
            assert.equal(deniedFolder?.gitState, "not-checked");
            assert.equal(
                deniedInv.branches.find((b) => b.branch === deniedWt.branch)?.state,
                "unknown",
            );
            assert.equal(
                deniedInv.staleRegistrations.some(
                    (s) => s.path === deniedWt.path && /missing folder/i.test(s.detail),
                ),
                false,
            );
        } finally {
            chmodSync(deniedParent, 0o700);
        }
    }
});

test("filePolicy hides external root markers, registry, and adjacent checkouts on parent and child inspection", async (t) => {
    const { base: sandbox, dataDir, storage } = makeStorageDir(t, "pp-fp-");
    const parentDir = join(sandbox, "projects");

    mkdirSync(parentDir, { recursive: true });
    const extRoot = await storage.ensureExternalWorktreeRoot({
        rootPath: join(parentDir, externalWorktreeRootName(storage.canonicalDataDir)),
        kind: "project-volume",
    });
    const wtA = join(extRoot, "wt-a");
    const wtB = join(extRoot, "wt-b");
    const markerPath = join(extRoot, WORKTREE_ROOT_MARKER);
    const registryPath = join(dataDir, WORKTREE_ROOT_REGISTRY);

    mkdirSync(wtA, { recursive: true });
    mkdirSync(wtB, { recursive: true });
    writeFileSync(join(wtA, "a.txt"), "mine\n");
    writeFileSync(join(wtB, "b.txt"), "other\n");
    writeFileSync(join(parentDir, "public.txt"), "ok\n");
    const linkToMarker = join(parentDir, "sneaky-marker");

    symlinkSync(markerPath, linkToMarker);

    const makePolicy = (cwd: string, unrestrictedWorkspace: boolean, session: string) =>
        filePolicy({
            dataDir,
            canonicalDataDir: storage.canonicalDataDir,
            managedStorage: storage,
            agentDir: join(sandbox, "agent"),
            cwd,
            unrestrictedWorkspace,
            session,
            ancestors: new Set(),
            inherited: [],
        });

    const parentPolicy = await makePolicy(parentDir, false, "1");

    assert.equal(parentPolicy.ordinaryTree, false);
    assert.equal(await parentPolicy.allow(join(parentDir, "public.txt")), true);

    for (const denied of [extRoot, markerPath, linkToMarker, join(wtA, "a.txt"), registryPath]) {
        assert.equal(await parentPolicy.allow(denied), false);
    }

    const childPolicy = await makePolicy(wtA, false, "2");

    assert.equal(await childPolicy.allow(join(wtA, "a.txt")), true);

    for (const denied of [join(wtB, "b.txt"), markerPath, registryPath]) {
        assert.equal(await childPolicy.allow(denied), false);
    }

    const guestPolicy = await makePolicy(wtA, true, "2");

    assert.equal(await guestPolicy.allow(markerPath), false);
    assert.equal(await guestPolicy.allow(registryPath), false);
});

test("ManagedStorage revalidates marker removal live, reconciles returning offline roots with preview, and isolates live per-root I/O errors", async (t) => {
    const { dataDir, storage: storage1 } = makeStorageDir(t, "pp-ms-reval-");
    const extParentA = makeTempDir(t, "pp-ms-reval-a-", separateParent());
    const extParentB = makeTempDir(t, "pp-ms-reval-b-", separateParent());
    const repo = initRepo(join(extParentA, "repo"));
    const rootA = join(extParentA, externalWorktreeRootName(storage1.canonicalDataDir));
    const rootB = join(extParentB, externalWorktreeRootName(storage1.canonicalDataDir));

    await storage1.ensureExternalWorktreeRoot({ rootPath: rootA, kind: "project-volume" });
    await storage1.ensureExternalWorktreeRoot({ rootPath: rootB, kind: "override" });
    const { child: wtA, proof: oldProof } = await pinChild(storage1, rootA);

    const aside = `${rootA}.offline`;

    renameSync(rootA, aside);
    const storage2 = new ManagedStorage(dataDir);

    await storage2.look(wtA);

    assert.equal(storage2.worktreeRootState(wtA)?.state, "unavailable");
    renameSync(aside, rootA);
    await storage2.look(wtA);
    const previewFs = crossVolumePreviewFs(extParentA, dataDir);
    const previewReturned = await previewWorktreePlacement({
        cwd: repo,
        dataDir,
        registry: storage2.worktreeRootRegistry(),
        ...(previewFs === undefined ? {} : { fsOps: previewFs }),
    });

    assert.equal(previewReturned.status, "ready");
    assert.equal(previewReturned.placement?.mode, "project-volume");
    assert.equal(previewReturned.placement?.rootPath, rootA);
    assert.equal(storage2.worktreeRootState(wtA)?.state, "verified");
    assert.equal(
        await storage2.ensureExternalWorktreeRoot({ rootPath: rootA, kind: "project-volume" }),
        rootA,
    );
    assert.equal(storage2.worktreeFolder(wtA), wtA);
    assert.equal(storage2.verifiedWorktreeFolder(wtA, oldProof), wtA);
    assert.equal(storage2.captureWorktree(wtA).state, "verified");

    const markerPath = join(rootA, WORKTREE_ROOT_MARKER);

    renameSync(markerPath, `${markerPath}.bak`);
    await storage2.look();
    assert.equal(storage2.worktreeRootState(wtA)?.state, "untrusted");
    assert.equal(storage2.worktreeRoots().find((r) => r.path === rootB)?.state, "verified");

    for (const op of [
        () => storage2.worktreeFolder(wtA),
        () => storage2.verifiedWorktreeFolder(wtA, oldProof),
        () => storage2.ensureExternalWorktreeRoot({ rootPath: rootA, kind: "project-volume" }),
        () => storage2.recordWorktree(join(rootA, "wt-new")),
    ]) {
        await assert.rejects(async () => op());
    }

    assert.equal(storage2.captureWorktree(wtA).state, "changed");
    renameSync(`${markerPath}.bak`, markerPath);

    if (canEnforcePosixPermissions()) {
        chmodSync(extParentA, 0o000);

        try {
            await storage2.look();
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
    const { base: profileBase, dataDir, storage } = makeStorageDir(t, "pp-ms-reg-");
    const extParentA = makeTempDir(t, "pp-ms-reg-a-", separateParent());
    const extParentB = makeTempDir(t, "pp-ms-reg-b-", separateParent());
    const extRepo = initRepo(join(extParentA, "repo"));
    const sameVolRepo = initRepo(join(profileBase, "local-repo"));
    const rootA = join(extParentA, externalWorktreeRootName(storage.canonicalDataDir));
    const rootB = join(extParentB, externalWorktreeRootName(storage.canonicalDataDir));
    const registryFile = join(storage.canonicalDataDir, WORKTREE_ROOT_REGISTRY);

    assert.deepEqual(storage.worktreeRootRegistry()?.roots, []);
    await storage.ensureExternalWorktreeRoot({ rootPath: rootA, kind: "project-volume" });
    const { child: wtA, proof: oldProof } = await pinChild(storage, rootA);
    const previewFs = crossVolumePreviewFs(extParentA, dataDir);
    const healthyExtPreview = await previewWorktreePlacement({
        cwd: extRepo,
        dataDir,
        registry: storage.worktreeRootRegistry(),
        ...(previewFs === undefined ? {} : { fsOps: previewFs }),
    });

    assert.equal(healthyExtPreview.status, "ready");
    assert.equal(healthyExtPreview.placement?.mode, "project-volume");
    assert.equal(healthyExtPreview.placement?.rootPath, rootA);

    const parsedGood = JSON.parse(readFileSync(registryFile, "utf8")) as {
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

        assert.equal(storage.worktreeRootRegistry(), null, `${label}: worktreeRootRegistry`);
        const extPreview = await previewWorktreePlacement({
            cwd: extRepo,
            dataDir,
            registry: storage.worktreeRootRegistry(),
            ...(previewFs === undefined ? {} : { fsOps: previewFs }),
        });

        assert.equal(extPreview.ok, false, `${label}: preview must block`);
        assert.equal(extPreview.code, "untrusted-existing-root");

        assert.equal(
            storage.worktreeRoots().find((r) => r.kind === "data-dir")?.state,
            "verified",
            `${label}: built-in root stays verified`,
        );
        const localPreview = await previewWorktreePlacement({
            cwd: sameVolRepo,
            dataDir,
            registry: storage.worktreeRootRegistry(),
            ...(previewFs === undefined ? {} : { fsOps: previewFs }),
        });

        assert.equal(localPreview.status, "ready", `${label}: built-in root preview stays ready`);
        assert.equal(
            localPreview.placement?.mode,
            "data-dir",
            `${label}: built-in root stays data-dir`,
        );

        await assert.rejects(() =>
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
            assert.equal(readFileSync(registryFile, "utf8"), corruptedRaw, `${label}: unchanged`);
        }

        assert.throws(
            () => storage.verifiedWorktreeFolder(wtA, oldProof),
            `${label}: prior proof stays refused`,
        );
    };

    for (const [label, payload] of [
        [
            "kind-changed",
            JSON.stringify({
                ...parsedGood,
                roots: [{ ...parsedGood.roots[0], kind: "override" }],
            }),
        ],
        ["corrupt-json", "{not-json"],
        [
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
        ],
        [
            "malformed-entry",
            JSON.stringify({
                ...parsedGood,
                roots: [...parsedGood.roots, { path: "relative" }],
            }),
        ],
        ["deleted-registry", null],
    ] as const) {
        await assertRefusedCleanly(label, payload);
    }

    const { storage: freshStorage } = makeStorageDir(t, "pp-ms-fresh-");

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

    await assert.rejects(() =>
        freshStorage.ensureExternalWorktreeRoot({ rootPath: freshRoot, kind: "override" }),
    );
    assert.equal(existsSync(freshRoot), false);
    assert.equal(readFileSync(externalReg, "utf8"), unexpectedRaw);

    const { base: capBase, dataDir: capData, storage: capStorage } = makeStorageDir(t, "pp-ms-c-");
    const tag = externalWorktreeRootName(capStorage.canonicalDataDir);
    const capRegistryFile = join(capStorage.canonicalDataDir, WORKTREE_ROOT_REGISTRY);
    const targetMarkerBytes = 960;
    const suffixBytes = Buffer.byteLength(
        join(`r${MAX_MANAGED_WORKTREE_ROOTS - 1}`, tag, WORKTREE_ROOT_MARKER),
    );
    let longPrefix = capBase;

    for (;;) {
        const remaining = targetMarkerBytes - (Buffer.byteLength(longPrefix) + 1 + suffixBytes);
        const chars = Math.min(60, Math.floor((remaining - 1) / 3));

        if (chars <= 0) {
            break;
        }

        longPrefix = join(longPrefix, "汉".repeat(chars));
    }

    let added = 0;
    let blockedRoot = "";
    let lastRegistryRaw = "";

    for (let i = 0; i < MAX_MANAGED_WORKTREE_ROOTS && blockedRoot === ""; i++) {
        const parent = join(longPrefix, `r${i}`);
        const rootPath = join(parent, tag);

        mkdirSync(parent, { recursive: true });

        try {
            await capStorage.ensureExternalWorktreeRoot({ rootPath, kind: "override" });
            added++;
            lastRegistryRaw = readFileSync(capRegistryFile, "utf8");
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);

            assert.equal(
                message,
                `Managed worktree root registry exceeds the maximum supported size (${MAX_REGISTRY_BYTES} bytes).`,
            );
            blockedRoot = rootPath;
        }
    }

    assert.ok(blockedRoot !== "" && added > 0 && added < MAX_MANAGED_WORKTREE_ROOTS);
    assert.ok(Buffer.byteLength(join(blockedRoot, WORKTREE_ROOT_MARKER)) < 1024);
    assert.equal(existsSync(blockedRoot), false);
    assert.equal(readFileSync(capRegistryFile, "utf8"), lastRegistryRaw);
    assert.equal(capStorage.worktreeRootRegistry()?.roots.length, added);
    assert.equal(new ManagedStorage(capData).worktreeRootRegistry()?.roots.length, added);
});
