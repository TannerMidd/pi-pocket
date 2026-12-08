// M4 slice 4b: B-local grant-confined optional Git worktree session starts for paired Team/PiP
// users and P1 human starts. Uses disposable loopback PocketApp instances, ephemeral local git
// repositories, and scripted faux models only (zero external hosts, zero production credentials).
import { cleanUp, context, home, lastText, owner, root, scriptedModel, until } from "./helpers.ts";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import { PeerAdmissionDoc, PeerWorkerCallsDoc, PeerWorkerProxiesDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import {
    assertNarrowedCeiling,
    ceilingFromPreset,
    formatPeerOperationKey,
    PEER_CAPABILITY_AGENT_ORCHESTRATE_V1,
    PEER_CAPABILITY_AGENT_READ_V1,
    PEER_CAPABILITY_APPROVE_V1,
    PEER_CAPABILITY_READ_V1,
    PEER_CAPABILITY_SESSIONS_V1,
    PEER_CAPABILITY_WORKTREE_V1,
    PeerMutationDelivery,
    peerPrincipalId,
    PeerProtocolError,
} from "../src/server/peers/index.ts";
import { git as runGit, GitError } from "../src/server/git.ts";
import {
    checkWorktreeDestinationSafety,
    inspectEligibleLocalGitRepoRootSync,
    setWorktreeGitForTest,
    setWorktreeSafetyEnvForTest,
} from "../src/server/worktrees.ts";

const ALLOWED_MODEL = "faux/faux-1";
const posixPeerWorktreeSkip =
    process.platform === "win32"
        ? "peer.worktree.v1 is intentionally withheld on Windows without NTFS owner/ACL verification"
        : false;

function runGitSync(cwd: string, args: string[]): string {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
            LC_ALL: "C",
        },
    });
}

function initGitRepo(
    dir: string,
    files: Record<string, string> = { "README.md": "hello\n" },
): string {
    mkdirSync(dir, { recursive: true });
    runGitSync(dir, ["init", "-b", "main"]);

    for (const [rel, content] of Object.entries(files)) {
        const full = join(dir, rel);

        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, content, "utf8");
    }

    runGitSync(dir, ["add", "."]);
    runGitSync(dir, ["commit", "-m", "initial commit"]);

    return realpathSync.native(dir);
}

interface ResourceBag {
    servers: Server[];
    apps: PocketApp[];
    providers: { app: PocketApp; providerId: string }[];
    cleanups: (() => void)[];
}

async function releaseBag(bag: ResourceBag): Promise<void> {
    for (const fn of bag.cleanups.splice(0).reverse()) {
        try {
            fn();
        } catch {
            // best effort
        }
    }

    for (const srv of bag.servers.splice(0).reverse()) {
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    for (const { app, providerId } of bag.providers.splice(0).reverse()) {
        try {
            app.models.unregisterProvider(providerId);
        } catch {
            // already unregistered
        }
    }

    for (const app of bag.apps.splice(0).reverse()) {
        try {
            await app.close();
        } catch {
            // already closed
        }
    }
}

async function openNode(
    bag: ResourceBag,
    options: {
        dataDir: string;
        cwd: string;
        displayName: string;
        model?: ReturnType<typeof scriptedModel>;
        script?: Parameters<typeof scriptedModel>[0];
        peerFolderBindings?: Record<string, string>;
        enableAgentTeams?: boolean;
        enablePip?: boolean;
        beforeOpen?: () => void;
    },
): Promise<{ app: PocketApp; server: Server; base: string; providerId: string }> {
    mkdirSync(options.dataDir, { recursive: true });
    mkdirSync(options.cwd, { recursive: true });
    options.beforeOpen?.();

    const model =
        options.model ??
        scriptedModel(options.script ?? (() => fauxAssistantMessage([fauxText("ok-worker")])));
    const app = await PocketApp.open({
        dataDir: options.dataDir,
        defaultCwd: options.cwd,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        peerDisplayName: options.displayName,
        ...(options.peerFolderBindings === undefined
            ? {}
            : { peerFolderBindings: options.peerFolderBindings }),
    });

    bag.apps.push(app);
    bag.providers.push({ app, providerId: model.provider.id });

    if (options.enableAgentTeams) {
        await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    }

    if (options.enablePip) {
        await app.setExtensionEnabled(owner(app), "pip.ts", true);
    }

    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
        peerIngress: { maxPerAddress: 200 },
    });
    const server = createServer(handler);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    bag.servers.push(server);

    const port = (server.address() as { port: number }).port;

    return { app, server, base: `http://127.0.0.1:${port}`, providerId: model.provider.id };
}

async function pairTwoApps(
    appA: PocketApp,
    appB: PocketApp,
    baseB: string,
    options: {
        preset: "watch" | "orchestrate" | "drive";
        folders: string[];
        folderBindings?: Record<string, string>;
        allowWorktree?: boolean;
        allowAgents?: boolean;
    },
): Promise<{ linkId: string }> {
    appA.enablePeers();
    appB.enablePeers();

    const serviceA = appA.peerService()!;
    const serviceB = appB.peerService()!;
    const ceiling = ceilingFromPreset(options.preset, {
        folders: options.folders,
        models: [ALLOWED_MODEL],
        ...(options.allowWorktree === undefined ? {} : { allowWorktree: options.allowWorktree }),
        ...(options.allowAgents === undefined ? {} : { allowAgents: options.allowAgents }),
    });
    const offer = serviceB.createPairingOffer({
        endpoint: baseB,
        ceiling,
        ...(options.folderBindings === undefined ? {} : { folderBindings: options.folderBindings }),
    });
    const paired = await appA.peerClient().pair({
        pairingString: offer.pairingString,
    });
    const pending = serviceB
        .listPendingConfirmations()
        .find((p) => p.linkId === paired.link.linkId);

    assert.ok(pending, "pending confirmation should exist on B");
    serviceB.confirmPendingPairing(pending.linkId, pending.callerFingerprint);

    if (ceiling.allowAgents) {
        serviceA.setOutgoingAgentsEnabled(paired.link.linkId, true);
    }

    await appA.peerClient().probe(paired.link.linkId);

    return { linkId: paired.link.linkId };
}

async function apiJson(
    base: string,
    token: string,
    path: string,
    options: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    const res = await fetch(`${base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            ...(method !== "GET" ? { "x-pocket": "1", "content-type": "application/json" } : {}),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const body = (await res.json()) as Record<string, unknown>;

    return { status: res.status, body };
}

after(() => {
    cleanUp();
});

describe("M4 slice 4b — B-local grant-confined Git worktrees", () => {
    test(
        "pure-FS repo root pinning rejects subfolders/symlinks/bare/empty, blocks hooks/filters/outside copies, and disables capability on unsafe destination",
        { skip: posixPeerWorktreeSkip, timeout: 30_000 },
        async () => {
            const bag: ResourceBag = { servers: [], apps: [], providers: [], cleanups: [] };

            try {
                const sandbox = mkdtempSync(join(root, "peer-wt-confinement-"));
                const repoRoot = initGitRepo(join(sandbox, "repo"), {
                    "src/app.txt": "original-content\n",
                    "packages/sub/file.txt": "sub-content\n",
                });
                const subDir = realpathSync.native(join(repoRoot, "packages/sub"));
                const plainDir = join(sandbox, "plain");
                const emptyRepo = join(sandbox, "empty-repo");
                const bareRepo = join(sandbox, "bare.git");
                const symlinkGitDir = join(sandbox, "symlink-git-repo");
                const outsideSecret = join(sandbox, "outside-secret.txt");
                const hookCanary = join(sandbox, "hook-ran.canary");
                const filterCanary = join(sandbox, "filter-ran.canary");

                mkdirSync(plainDir, { recursive: true });
                mkdirSync(emptyRepo, { recursive: true });
                runGitSync(emptyRepo, ["init", "-b", "main"]);
                mkdirSync(bareRepo, { recursive: true });
                runGitSync(bareRepo, ["init", "--bare"]);
                mkdirSync(symlinkGitDir, { recursive: true });
                symlinkSync(join(repoRoot, ".git"), join(symlinkGitDir, ".git"));
                writeFileSync(outsideSecret, "TOP_SECRET_HOST_DATA\n", "utf8");

                // Configure hostile hook, smudge/clean filter, .worktreeinclude, and untracked symlink in repoRoot.
                const hooksDir = join(repoRoot, ".git", "hooks");

                mkdirSync(hooksDir, { recursive: true });
                writeFileSync(
                    join(hooksDir, "post-checkout"),
                    `#!/bin/sh\necho pwned > ${JSON.stringify(hookCanary)}\n`,
                    { mode: 0o755 },
                );
                writeFileSync(join(repoRoot, ".gitattributes"), "*.txt filter=evil\n", "utf8");
                runGitSync(repoRoot, ["add", ".gitattributes"]);
                runGitSync(repoRoot, ["commit", "-m", "add filter attr"]);
                runGitSync(repoRoot, [
                    "config",
                    "filter.evil.smudge",
                    `sh -c 'echo smudge > ${filterCanary}; cat'`,
                ]);
                runGitSync(repoRoot, [
                    "config",
                    "filter.evil.clean",
                    `sh -c 'echo clean > ${filterCanary}; cat'`,
                ]);
                // Dirty/untracked files and .worktreeinclude in B checkout MUST NOT leak into peer worktree.
                writeFileSync(join(repoRoot, "src/app.txt"), "DIRTY_HOST_UNCOMMITTED\n", "utf8");
                writeFileSync(join(repoRoot, "untracked-host.txt"), "HOST_SCRATCH\n", "utf8");
                mkdirSync(join(repoRoot, "ignored-dir"), { recursive: true });
                writeFileSync(join(repoRoot, "ignored-dir/secret.env"), "API_KEY=123\n", "utf8");
                writeFileSync(
                    join(repoRoot, ".worktreeinclude"),
                    "ignored-dir\nuntracked-host.txt\n",
                    "utf8",
                );
                symlinkSync(outsideSecret, join(repoRoot, "escaped-link.txt"));

                // Pure-FS repo root checks (zero subprocesses).
                const okRoot = inspectEligibleLocalGitRepoRootSync(repoRoot);

                assert.equal(okRoot.eligible, true);
                assert.equal(okRoot.eligible && okRoot.hasHeadCommit, true);
                assert.equal(inspectEligibleLocalGitRepoRootSync(subDir).eligible, false);
                assert.equal(
                    inspectEligibleLocalGitRepoRootSync(realpathSync.native(plainDir)).eligible,
                    false,
                );
                assert.equal(
                    inspectEligibleLocalGitRepoRootSync(realpathSync.native(bareRepo)).eligible,
                    false,
                );
                assert.equal(
                    inspectEligibleLocalGitRepoRootSync(realpathSync.native(symlinkGitDir))
                        .eligible,
                    false,
                );

                const emptyCheck = inspectEligibleLocalGitRepoRootSync(
                    realpathSync.native(emptyRepo),
                );

                assert.equal(emptyCheck.eligible, true);
                assert.equal(emptyCheck.eligible && emptyCheck.hasHeadCommit, false);

                // Pairing + discovery on safe B.
                const nodeA = await openNode(bag, {
                    dataDir: join(sandbox, "data-a"),
                    cwd: join(sandbox, "cwd-a"),
                    displayName: "Home A",
                });
                const nodeB = await openNode(bag, {
                    dataDir: join(sandbox, "data-b"),
                    cwd: join(sandbox, "cwd-b"),
                    displayName: "Repo B",
                });
                const bindings = {
                    Repo: repoRoot,
                    Sub: subDir,
                    Plain: realpathSync.native(plainDir),
                    Empty: realpathSync.native(emptyRepo),
                };
                const { linkId } = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                    preset: "drive",
                    folders: Object.keys(bindings),
                    folderBindings: bindings,
                    allowWorktree: true,
                });

                // Discover folders: only Repo is worktree-eligible; ZERO hooks/filters ran; ZERO B paths exposed.
                const discovered = await nodeA.app
                    .peerClient()
                    .listFolders(linkId, { refresh: true });

                assert.equal(discovered.canWorktree, true);
                assert.equal(
                    existsSync(hookCanary),
                    false,
                    "pairing/discovery must not run git hooks",
                );
                assert.equal(
                    existsSync(filterCanary),
                    false,
                    "pairing/discovery must not run git filters",
                );

                const wireText = JSON.stringify(discovered);

                assert.equal(
                    wireText.includes(repoRoot),
                    false,
                    "absolute B path must never cross wire",
                );
                assert.equal(wireText.includes(".git"), false, ".git path must never cross wire");

                const byLabel = new Map(discovered.folders.map((f) => [f.label, f]));

                assert.equal(byLabel.get("Repo")?.worktree, true);
                assert.equal(byLabel.get("Sub")?.worktree, undefined);
                assert.equal(byLabel.get("Plain")?.worktree, undefined);
                assert.equal(byLabel.get("Empty")?.worktree, undefined);

                // Starting worktree in Sub, Plain, or Empty MUST fail closed without falling back to source cwd.
                const sessionsBefore = nodeB.app.sessions().length;

                for (const badFolder of ["Sub", "Plain", "Empty"]) {
                    await assert.rejects(
                        nodeA.app.peerClient().startSession(linkId, {
                            operationKey: formatPeerOperationKey(
                                Date.now(),
                                `bad-folder-${badFolder}-0001`,
                            ),
                            folder: badFolder,
                            model: ALLOWED_MODEL,
                            message: "must refuse",
                            worktree: true,
                        }),
                        (err: unknown) =>
                            err instanceof PeerProtocolError &&
                            (err.status === 400 || err.status === 403),
                    );
                }

                assert.equal(
                    nodeB.app.sessions().length,
                    sessionsBefore,
                    "failed worktree starts must create zero sessions",
                );

                // Later `git init` in Plain MUST NOT widen the existing link's pinned worktreeRepoRoots!
                initGitRepo(plainDir, { "late.txt": "late\n" });
                const rediscovered = await nodeA.app
                    .peerClient()
                    .listFolders(linkId, { refresh: true });

                assert.equal(
                    rediscovered.folders.find((f) => f.label === "Plain")?.worktree,
                    undefined,
                    "later git init must not widen existing pinned grant",
                );

                // Valid worktree start in Repo: hooks/filters DO NOT run, dirty/untracked/outside files NOT copied, private 0700 mode!
                const started = await nodeA.app.peerClient().startSession(linkId, {
                    operationKey: formatPeerOperationKey(Date.now(), "good-wt-start-001"),
                    folder: "Repo",
                    model: ALLOWED_MODEL,
                    title: "Clean Isolated",
                    message: "inspect repo cleanly",
                    worktree: true,
                });

                assert.ok(
                    started.worktreeBranch?.startsWith("pocket/peer-"),
                    "expected B-controlled pocket/peer-* branch",
                );
                assert.equal(
                    existsSync(hookCanary),
                    false,
                    "hardened worktree add must not execute repository hooks",
                );
                assert.equal(
                    existsSync(filterCanary),
                    false,
                    "hardened worktree add must not execute smudge/clean filters",
                );

                const metaB = nodeB.app.sessionMeta(started.sessionId as unknown as ConversationId);

                assert.ok(metaB?.worktree, "B session metadata must record worktree");
                assert.equal(metaB.cwd, metaB.worktree.path);
                assert.notEqual(metaB.cwd, repoRoot);
                assert.equal(metaB.worktree.source, repoRoot);
                assert.equal(
                    readFileSync(join(metaB.worktree.path, "src/app.txt"), "utf8"),
                    "original-content\n",
                );
                assert.equal(existsSync(join(metaB.worktree.path, "untracked-host.txt")), false);
                assert.equal(existsSync(join(metaB.worktree.path, "ignored-dir")), false);
                assert.equal(existsSync(join(metaB.worktree.path, "escaped-link.txt")), false);

                if (process.platform !== "win32") {
                    const wtStat = lstatSync(metaB.worktree.path);

                    assert.equal(
                        wtStat.mode & 0o077,
                        0,
                        "peer worktree folder must be privately 0700",
                    );
                }

                // Unsafe destination (world-readable 0755 worktrees dir): capability MUST stay off with exact reason!
                const unsafeDir = join(sandbox, "data-unsafe");
                const unsafeWorktrees = join(unsafeDir, "worktrees");

                mkdirSync(unsafeWorktrees, { recursive: true });

                if (process.platform !== "win32") {
                    chmodSync(unsafeWorktrees, 0o755);
                }

                const nodeUnsafe = await openNode(bag, {
                    dataDir: unsafeDir,
                    cwd: join(sandbox, "cwd-unsafe"),
                    displayName: "Unsafe B",
                });

                if (process.platform !== "win32") {
                    const safety = checkWorktreeDestinationSafety(nodeUnsafe.app.managedStorage);

                    assert.equal(safety.safe, false);
                    assert.match(safety.reason, /0700|private/i);

                    nodeUnsafe.app.enablePeers();
                    const descRes = await fetch(`${nodeUnsafe.base}/peer/v1/descriptor`);
                    const desc = (await descRes.json()) as { capabilities: string[] };

                    assert.equal(
                        desc.capabilities.includes(PEER_CAPABILITY_WORKTREE_V1),
                        false,
                        "peer.worktree.v1 must stay OFF when worktree destination safety fails",
                    );

                    const mgmt = await apiJson(
                        nodeUnsafe.base,
                        nodeUnsafe.app.config.ownerToken,
                        "/api/peers",
                    );

                    assert.equal(mgmt.status, 200);
                    assert.equal((mgmt.body.worktreeSafety as { safe: boolean }).safe, false);
                    assert.match(
                        (mgmt.body.worktreeSafety as { reason: string }).reason,
                        /0700|private/i,
                    );
                }
            } finally {
                await releaseBag(bag);
            }
        },
    );

    test(
        "non-widening legacy/default links, narrowing off allowWorktree, Team & PiP worktree edits isolated from B checkout, fork ownership/payer, and cleanup retention",
        { skip: posixPeerWorktreeSkip, timeout: 60_000 },
        async () => {
            const bag: ResourceBag = { servers: [], apps: [], providers: [], cleanups: [] };

            try {
                const sandbox = mkdtempSync(join(root, "peer-wt-e2e-"));
                const repoRoot = initGitRepo(join(sandbox, "project"), {
                    "notes.txt": "base-version\n",
                });

                // Verify Watch preset forbids allowWorktree and default presets keep allowWorktree off + non-widening.
                assert.throws(
                    () => ceilingFromPreset("watch", { allowWorktree: true }),
                    (err: unknown) =>
                        err instanceof PeerProtocolError && err.code === "INVALID_INPUT",
                );
                const defaultDrive = ceilingFromPreset("drive", {
                    folders: ["Repo"],
                    models: [ALLOWED_MODEL],
                });

                assert.equal(defaultDrive.allowWorktree, undefined);
                assert.throws(
                    () =>
                        assertNarrowedCeiling(defaultDrive, {
                            ...defaultDrive,
                            allowWorktree: true,
                        }),
                    (err: unknown) =>
                        err instanceof PeerProtocolError && err.code === "CEILING_WIDENING",
                );

                // Single shared scripted faux model routing both Lead (A) and Worker (B) turns cleanly.
                let teamStep = 0;
                let bWriteCount = 0;
                const sharedModel = scriptedModel((ctx) => {
                    const { role, text } = lastText(ctx as never);

                    if (role === "toolResult") {
                        return fauxAssistantMessage([fauxText("Finished step.")]);
                    }

                    if (text.includes("START_TEAM_DEFAULT_DENY")) {
                        return fauxAssistantMessage(
                            [
                                fauxToolCall("team", {
                                    action: "start",
                                    on: "Legacy Box B",
                                    folder: "Repo",
                                    title: "Should Fail",
                                    request: ["m1"],
                                    notes: "SHOULD_NOT_RUN",
                                    worktree: true,
                                }),
                            ],
                            { stopReason: "toolUse" },
                        );
                    }

                    if (text.includes("START_TEAM_WT") && teamStep === 0) {
                        teamStep = 1;

                        return fauxAssistantMessage(
                            [
                                fauxToolCall("team", {
                                    action: "start",
                                    on: "Worker Box B",
                                    folder: "Repo",
                                    title: "Team WT Worker",
                                    request: ["m2"],
                                    notes: "WRITE_TEAM_FILE",
                                    worktree: true,
                                }),
                            ],
                            { stopReason: "toolUse" },
                        );
                    }

                    if (text.includes("START_PIP_WT") && teamStep === 1) {
                        teamStep = 2;

                        return fauxAssistantMessage(
                            [
                                fauxToolCall("session_start", {
                                    on: "Worker Box B",
                                    folder: "Repo",
                                    title: "PiP WT Worker",
                                    request: ["m1"],
                                    notes: "WRITE_PIP_FILE",
                                    worktree: true,
                                }),
                            ],
                            { stopReason: "toolUse" },
                        );
                    }

                    if (text.includes("WRITE_TEAM_FILE") && bWriteCount === 0) {
                        bWriteCount = 1;

                        return fauxAssistantMessage(
                            [
                                fauxToolCall("write", {
                                    path: "notes.txt",
                                    content: "team-worktree-edit\n",
                                }),
                            ],
                            { stopReason: "toolUse" },
                        );
                    }

                    if (text.includes("WRITE_PIP_FILE") && bWriteCount === 1) {
                        bWriteCount = 2;

                        return fauxAssistantMessage(
                            [
                                fauxToolCall("write", {
                                    path: "notes.txt",
                                    content: "pip-worktree-edit\n",
                                }),
                            ],
                            { stopReason: "toolUse" },
                        );
                    }

                    return fauxAssistantMessage([fauxText("Worker done.")]);
                });

                const nodeA = await openNode(bag, {
                    dataDir: join(sandbox, "data-a"),
                    cwd: join(sandbox, "cwd-a"),
                    displayName: "Lead Box A",
                    enableAgentTeams: true,
                    enablePip: true,
                    model: sharedModel,
                });
                const nodeB = await openNode(bag, {
                    dataDir: join(sandbox, "data-b"),
                    cwd: join(sandbox, "cwd-b"),
                    displayName: "Worker Box B",
                    model: sharedModel,
                });

                // Also open a second B server with a DEFAULT Drive link (allowWorktree: false) to verify non-widening.
                const nodeLegacyB = await openNode(bag, {
                    dataDir: join(sandbox, "data-legacy-b"),
                    cwd: join(sandbox, "cwd-legacy-b"),
                    displayName: "Legacy Box B",
                    model: sharedModel,
                });

                nodeA.app.config.subagentModels = [ALLOWED_MODEL];
                nodeB.app.config.subagentModels = [ALLOWED_MODEL];
                nodeLegacyB.app.config.subagentModels = [ALLOWED_MODEL];

                const legacyLink = await pairTwoApps(nodeA.app, nodeLegacyB.app, nodeLegacyB.base, {
                    preset: "drive",
                    folders: ["Repo"],
                    folderBindings: { Repo: repoRoot },
                    allowAgents: true,
                    allowWorktree: false,
                });

                assert.ok(legacyLink.linkId);

                const worktreeLink = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                    preset: "drive",
                    folders: ["Repo"],
                    folderBindings: { Repo: repoRoot },
                    allowAgents: true,
                    allowWorktree: true,
                });

                const ownerA = owner(nodeA.app);
                const ownerB = owner(nodeB.app);
                const lead = (
                    await nodeA.app.commands.createSession(
                        ownerA,
                        {
                            cwd: join(sandbox, "cwd-a"),
                            title: "Lead",
                        },
                        { model: { provider: "faux", modelId: "faux-1" } },
                    )
                ).id;

                // 1. Default Drive link WITHOUT allowWorktree refuses Team worktree start with zero B sessions created.
                const denySub = await nodeA.app.commands.submit(lead, ownerA, {
                    text: "START_TEAM_DEFAULT_DENY",
                    requestId: "deny-wt-1",
                });

                await (await nodeA.app.harness.submission(denySub.submissionId, context))!.wait(
                    context,
                );
                await until(() => !nodeA.app.isBusy(lead), "lead idle after deny", 15_000);
                assert.equal(
                    nodeLegacyB.app.sessions().length,
                    0,
                    "default link must refuse worktree start",
                );

                // 2. Opted-in link: Team lead starts a remote worktree worker on B.
                const teamSub = await nodeA.app.commands.submit(lead, ownerA, {
                    text: "START_TEAM_WT",
                    requestId: "team-wt-1",
                });

                await (await nodeA.app.harness.submission(teamSub.submissionId, context))!.wait(
                    context,
                );
                await until(
                    async () => {
                        const doc = await nodeA.app.harness.snapshot(
                            PeerWorkerProxiesDoc,
                            lead,
                            context,
                        );

                        return Object.keys(doc?.items ?? {}).length === 1;
                    },
                    "team peer worker proxy",
                    15_000,
                );
                await until(
                    () => nodeB.app.sessions().length === 1,
                    "B team worker session",
                    15_000,
                );

                const teamWorkerB = nodeB.app.sessions()[0]!;
                const teamWorkerCid = teamWorkerB.id as unknown as ConversationId;

                await until(() => !nodeB.app.isBusy(teamWorkerCid), "B team worker idle", 15_000);
                await until(() => !nodeA.app.isBusy(lead), "lead idle after team start", 15_000);

                const teamMetaB = nodeB.app.sessionMeta(teamWorkerCid)!;

                assert.ok(teamMetaB.worktree, "Team worker must have a worktree on B");
                assert.equal(teamMetaB.createdBy, peerPrincipalId(worktreeLink.linkId));
                assert.equal(teamMetaB.peerOrigin?.linkId, worktreeLink.linkId);
                assert.equal(
                    readFileSync(join(teamMetaB.worktree.path, "notes.txt"), "utf8"),
                    "team-worktree-edit\n",
                );
                assert.equal(
                    readFileSync(join(repoRoot, "notes.txt"), "utf8"),
                    "base-version\n",
                    "B source checkout must remain untouched!",
                );

                // Verify ZERO absolute B paths or `.git` leaked into A's proxy/call docs.
                const proxiesSnap = await nodeA.app.harness.snapshot(
                    PeerWorkerProxiesDoc,
                    lead,
                    context,
                );
                const callsSnap = await nodeA.app.harness.snapshot(
                    PeerWorkerCallsDoc,
                    lead,
                    context,
                );
                const serializedA = JSON.stringify({ proxiesSnap, callsSnap });

                assert.equal(serializedA.includes(repoRoot), false);
                assert.equal(serializedA.includes(teamMetaB.worktree.path), false);
                assert.equal(serializedA.includes(".git"), false);
                assert.ok(
                    Object.values(proxiesSnap!.items)[0]!.worktreeBranch?.startsWith(
                        "pocket/peer-",
                    ),
                );

                // 3. PiP starts its OWN separate remote worktree worker on B (never reuses Team worker's tree).
                const pipId = await nodeA.app.pip.ensure(ownerA);

                await nodeA.app.commands.configure(pipId, ownerA, {
                    model: { provider: "faux", modelId: "faux-1" },
                });
                await until(() => !nodeA.app.isBusy(pipId), "pip idle", 10_000);

                const pipSub = await nodeA.app.commands.submit(pipId, ownerA, {
                    text: "START_PIP_WT",
                    requestId: "pip-wt-1",
                });

                await (await nodeA.app.harness.submission(pipSub.submissionId, context))!.wait(
                    context,
                );
                await until(
                    () => nodeB.app.sessions().length === 2,
                    "B pip worker session",
                    15_000,
                );

                const pipWorkerB = nodeB.app.sessions().find((s) => s.id !== teamWorkerB.id)!;
                const pipWorkerCid = pipWorkerB.id as unknown as ConversationId;

                await until(() => !nodeB.app.isBusy(pipWorkerCid), "B pip worker idle", 15_000);
                await until(() => !nodeA.app.isBusy(pipId), "pip idle after start", 15_000);

                const pipMetaB = nodeB.app.sessionMeta(pipWorkerCid)!;

                assert.ok(pipMetaB.worktree, "PiP worker must have its own worktree on B");
                assert.notEqual(pipMetaB.worktree.path, teamMetaB.worktree.path);
                assert.notEqual(pipMetaB.worktree.branch, teamMetaB.worktree.branch);
                assert.equal(
                    readFileSync(join(pipMetaB.worktree.path, "notes.txt"), "utf8"),
                    "pip-worktree-edit\n",
                );
                assert.equal(readFileSync(join(repoRoot, "notes.txt"), "utf8"), "base-version\n");

                // 4. Live fork on B preserves peerOrigin while attributing fork ownership/payer to B's owner.
                const forked = await nodeB.app.commands.fork(teamWorkerCid, ownerB, {});
                const forkedMeta = nodeB.app.sessionMeta(forked.id)!;

                assert.equal(
                    forkedMeta.peerOrigin?.linkId,
                    worktreeLink.linkId,
                    "fork must inherit peerOrigin",
                );
                assert.equal(
                    forkedMeta.createdBy,
                    ownerB.id,
                    "fork must record B owner as fork creator/payer",
                );

                // Shared live fork prevents unsafe deletion of the worktree (409).
                await assert.rejects(
                    nodeB.app.commands.removeWorktree(teamWorkerCid, ownerB, true),
                    { status: 409 },
                    "must refuse removing worktree shared by a live fork",
                );

                // Archive team & pip workers; verify SessionCleanup retains edited worktree (`changes`),
                // then after committing, cleans up clean worktree while keeping the branch!
                await nodeB.app.commands.updateSession(teamWorkerCid, ownerB, { archived: true });
                await nodeB.app.commands.updateSession(pipWorkerCid, ownerB, { archived: true });

                const pipPlanDirty = await nodeB.app.sessionCleanup.plan(ownerB.id, [
                    Number(pipWorkerCid),
                ]);

                assert.equal(
                    pipPlanDirty[0]?.worktree?.state,
                    "changes",
                    "edited worktree must be flagged as changes",
                );

                const cleanDirtyResult = await nodeB.app.sessionCleanup.cleanUp(ownerB.id, [
                    Number(pipWorkerCid),
                ]);

                assert.equal(
                    cleanDirtyResult[0]?.done,
                    false,
                    "cleanup must retain worktree with uncommitted edits",
                );
                assert.equal(
                    existsSync(pipMetaB.worktree.path),
                    true,
                    "edited worktree directory must remain intact",
                );

                // Commit the PiP worker's edit on its branch, then cleanUp removes ONLY the worktree folder and keeps the branch.
                runGitSync(pipMetaB.worktree.path, ["add", "notes.txt"]);
                runGitSync(pipMetaB.worktree.path, ["commit", "-m", "worker commit"]);

                const cleanCommitted = await nodeB.app.sessionCleanup.cleanUp(ownerB.id, [
                    Number(pipWorkerCid),
                ]);

                assert.equal(
                    cleanCommitted[0]?.done,
                    true,
                    "committed clean worktree should clean up",
                );
                assert.equal(
                    existsSync(pipMetaB.worktree.path),
                    false,
                    "worktree directory removed",
                );

                const branches = runGitSync(repoRoot, [
                    "branch",
                    "--list",
                    pipMetaB.worktree.branch,
                ]).trim();

                assert.ok(
                    branches.includes(pipMetaB.worktree.branch),
                    "committed worktree branch must stay in repo",
                );

                // 5. Narrowing allowWorktree off on B immediately refuses new worktree starts.
                const incoming = nodeB.app.peerService()!.getIncomingLink(worktreeLink.linkId)!;

                await nodeB.app.narrowIncomingPeerLinkDetailed(worktreeLink.linkId, {
                    ...incoming.ceiling,
                    allowWorktree: false,
                });

                await assert.rejects(
                    nodeA.app.peerClient().startSession(worktreeLink.linkId, {
                        operationKey: formatPeerOperationKey(Date.now(), "after-narrow-wt-001"),
                        folder: "Repo",
                        model: ALLOWED_MODEL,
                        message: "should fail after narrow",
                        worktree: true,
                    }),
                    (err: unknown) => err instanceof PeerProtocolError && err.status === 403,
                );
            } finally {
                await releaseBag(bag);
            }
        },
    );

    test(
        "idempotent replay, key conflict, Commit-1/Commit-2 restart recovery, and crash-safe orphan worktree cleanup",
        { skip: posixPeerWorktreeSkip, timeout: 60_000 },
        async () => {
            const bag: ResourceBag = { servers: [], apps: [], providers: [], cleanups: [] };

            try {
                const sandbox = mkdtempSync(join(root, "peer-wt-durable-"));
                const repoRoot = initGitRepo(join(sandbox, "repo"), { "index.txt": "v1\n" });
                const dataDirA = join(sandbox, "data-a");
                const dataDirB = join(sandbox, "data-b");
                const cwdA = join(sandbox, "cwd-a");
                const cwdB = join(sandbox, "cwd-b");

                const nodeA = await openNode(bag, {
                    dataDir: dataDirA,
                    cwd: cwdA,
                    displayName: "Home A",
                });
                const nodeB = await openNode(bag, {
                    dataDir: dataDirB,
                    cwd: cwdB,
                    displayName: "Durable B",
                });
                const { linkId } = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                    preset: "drive",
                    folders: ["Repo"],
                    folderBindings: { Repo: repoRoot },
                    allowWorktree: true,
                });

                // 1. Idempotent replay with same operationKey creates ONLY ONE worktree and ONE branch.
                const opKey = formatPeerOperationKey(Date.now(), "idempotent-wt-0001");
                const first = await nodeA.app.peerClient().startSession(linkId, {
                    operationKey: opKey,
                    folder: "Repo",
                    model: ALLOWED_MODEL,
                    title: "Replay Test",
                    message: "run once",
                    worktree: true,
                });
                const wtCountAfterFirst = readdirSync(join(dataDirB, "worktrees")).length;
                const replay = await nodeA.app.peerClient().startSession(linkId, {
                    operationKey: opKey,
                    folder: "Repo",
                    model: ALLOWED_MODEL,
                    title: "Replay Test",
                    message: "run once",
                    worktree: true,
                });

                assert.equal(replay.status, "replayed");
                assert.equal(replay.sessionId, first.sessionId);
                assert.equal(replay.worktreeBranch, first.worktreeBranch);
                assert.equal(readdirSync(join(dataDirB, "worktrees")).length, wtCountAfterFirst);

                // Same key with worktree:false conflicts (409 OPERATION_KEY_CONFLICT).
                await assert.rejects(
                    nodeA.app.peerClient().startSession(linkId, {
                        operationKey: opKey,
                        folder: "Repo",
                        model: ALLOWED_MODEL,
                        title: "Replay Test",
                        message: "run once",
                        worktree: false,
                    }),
                    (err: unknown) =>
                        err instanceof PeerProtocolError && err.code === "OPERATION_KEY_CONFLICT",
                );

                // 2. Simulated failure right after git worktree add (before Commit 1): unattached worktree & branch discarded immediately!
                const serviceB = nodeB.app.peerService()!;
                const incoming = serviceB.getIncomingLink(linkId)!;
                let observedCrashWtPath: string | undefined;
                let observedCrashBranch: string | undefined;
                const crashingDelivery = new PeerMutationDelivery(nodeB.app, {
                    afterWorktreeCreate: (wt) => {
                        observedCrashWtPath = wt.path;
                        observedCrashBranch = wt.branch;

                        throw new Error("simulated crash before commit 1");
                    },
                });
                const crashKey = formatPeerOperationKey(Date.now(), "crash-before-c1-0001");

                await assert.rejects(
                    crashingDelivery.startSession(
                        {
                            callerPeerId: incoming.peerId,
                            linkId,
                            role: "person",
                            service: serviceB,
                            expectedServiceGeneration: serviceB.generation,
                            expectedPolicyGeneration: serviceB.policyGeneration,
                        },
                        {
                            op: "start",
                            operationKey: crashKey,
                            payload: {
                                folder: "Repo",
                                model: ALLOWED_MODEL,
                                message: "crash before commit 1",
                                worktree: true,
                            },
                        },
                    ),
                );
                assert.ok(observedCrashWtPath);
                assert.equal(
                    existsSync(observedCrashWtPath),
                    false,
                    "unattached worktree must be discarded",
                );
                assert.equal(
                    runGitSync(repoRoot, ["branch", "--list", observedCrashBranch!]).trim(),
                    "",
                    "unattached branch must be deleted",
                );

                // 3. Simulated SIGKILL orphan (stagedWorktrees entry + real orphaned worktree on disk) +
                //    simulated Commit-1 -> restart -> Commit-2 recovery!
                const orphanName = "peer-orphan-deadbeef";
                const orphanBranch = `pocket/${orphanName}`;
                const orphanPath = join(nodeB.app.managedStorage.root("worktrees"), orphanName);

                runGitSync(repoRoot, ["worktree", "add", "-b", orphanBranch, orphanPath, "HEAD"]);
                nodeB.app.managedStorage.recordWorktree(orphanName);
                await nodeB.app.peerMutations.admission.recordStagedWorktree({
                    name: orphanName,
                    branch: orphanBranch,
                    path: orphanPath,
                    source: repoRoot,
                    linkId,
                    durableKey: "a".repeat(64),
                    createdAtMs: Date.now(),
                });

                // Also inject a Commit-1-only pending worktree start by failing Commit 2 before restart.
                const pendingKey = formatPeerOperationKey(Date.now(), "restart-recover-wt-0001");
                const c2FailDelivery = new PeerMutationDelivery(nodeB.app, {
                    beforeStartInitialInput: () => {
                        throw new Error("simulated crash before commit 2");
                    },
                });

                await assert.rejects(
                    c2FailDelivery.startSession(
                        {
                            callerPeerId: incoming.peerId,
                            linkId,
                            role: "person",
                            service: serviceB,
                            expectedServiceGeneration: serviceB.generation,
                            expectedPolicyGeneration: serviceB.policyGeneration,
                        },
                        {
                            op: "start",
                            operationKey: pendingKey,
                            payload: {
                                folder: "Repo",
                                model: ALLOWED_MODEL,
                                title: "Survives Restart",
                                message: "recover after restart",
                                worktree: true,
                            },
                        },
                    ),
                );

                // Close B and reopen B (real restart!).
                const liveFirstMeta = nodeB.app.sessionMeta(
                    first.sessionId as unknown as ConversationId,
                )!;
                const liveFirstWtPath = liveFirstMeta.worktree!.path;
                const idxB = bag.apps.indexOf(nodeB.app);
                const srvIdxB = bag.servers.indexOf(nodeB.server);

                nodeB.server.closeAllConnections?.();
                await new Promise<void>((resolve) => nodeB.server.close(() => resolve()));

                if (srvIdxB >= 0) {
                    bag.servers.splice(srvIdxB, 1);
                }

                await nodeB.app.close();

                if (idxB >= 0) {
                    bag.apps.splice(idxB, 1);
                }

                const nodeB2 = await openNode(bag, {
                    dataDir: dataDirB,
                    cwd: cwdB,
                    displayName: "Durable B",
                });

                await nodeB2.app.recoverPendingPeerMutations({ waitForTask: true });

                assert.equal(
                    existsSync(orphanPath),
                    false,
                    "orphan worktree directory must be removed",
                );
                assert.equal(
                    runGitSync(repoRoot, ["branch", "--list", orphanBranch]).trim(),
                    "",
                    "orphan branch must be deleted",
                );
                assert.equal(
                    existsSync(liveFirstWtPath),
                    true,
                    "live owned worker worktree must NEVER be deleted",
                );

                const admissionAfter = await nodeB2.app.harness.snapshot(PeerAdmissionDoc, context);

                assert.equal(
                    admissionAfter?.stagedWorktrees,
                    undefined,
                    "stagedWorktrees cleared after sweep",
                );

                // Re-point A to B2's new port, probe, and replay pendingKey -> returns replayed with worktreeBranch!
                nodeA.app.peerService()!.updateOutgoingEndpoint(linkId, nodeB2.base);
                await nodeA.app.peerClient().probe(linkId);

                const recoveredReply = await nodeA.app.peerClient().startSession(linkId, {
                    operationKey: pendingKey,
                    folder: "Repo",
                    model: ALLOWED_MODEL,
                    title: "Survives Restart",
                    message: "recover after restart",
                    worktree: true,
                });

                assert.equal(recoveredReply.status, "replayed");
                assert.ok(recoveredReply.worktreeBranch?.startsWith("pocket/peer-"));
                assert.equal(
                    nodeB2.app.sessionMeta(recoveredReply.sessionId as unknown as ConversationId)
                        ?.worktree?.branch,
                    recoveredReply.worktreeBranch,
                );

                // 4. Revoking the link on B refuses subsequent worktree starts and retains existing worktree on disk.
                nodeB2.app.peerService()!.revokeIncomingLink(linkId);

                await assert.rejects(
                    nodeA.app.peerClient().startSession(linkId, {
                        operationKey: formatPeerOperationKey(Date.now(), "revoked-wt-000001"),
                        folder: "Repo",
                        model: ALLOWED_MODEL,
                        message: "should fail after revoke",
                        worktree: true,
                    }),
                    (err: unknown) =>
                        err instanceof PeerProtocolError &&
                        (err.code === "REMOTE_REJECTED" ||
                            err.status === 401 ||
                            err.status === 403),
                );
                assert.equal(
                    existsSync(liveFirstWtPath),
                    true,
                    "revoking link must not destroy existing worktree edits on B",
                );
            } finally {
                await releaseBag(bag);
            }
        },
    );

    test(
        "peer worktree fails closed on Git driver config errors before checkout and guards staged cleanup against foreign data",
        { skip: posixPeerWorktreeSkip, timeout: 45_000 },
        async () => {
            const bag: ResourceBag = { servers: [], apps: [], providers: [], cleanups: [] };

            try {
                const sandbox = mkdtempSync(join(root, "peer-wt-driver-fail-"));
                const repoRoot = initGitRepo(join(sandbox, "repo"), {
                    "app.txt": "clean-committed\n",
                });

                // Harmless no-op driver fixture only (no active hooks or external executables).
                runGitSync(repoRoot, ["config", "--local", "filter.noop.clean", "cat"]);

                const nodeA = await openNode(bag, {
                    dataDir: join(sandbox, "data-a"),
                    cwd: join(sandbox, "cwd-a"),
                    displayName: "Home A",
                });
                const nodeB = await openNode(bag, {
                    dataDir: join(sandbox, "data-b"),
                    cwd: join(sandbox, "cwd-b"),
                    displayName: "Driver Guard B",
                });
                const { linkId } = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                    preset: "drive",
                    folders: ["Repo"],
                    folderBindings: { Repo: repoRoot },
                    allowWorktree: true,
                });

                // 1. Injected Git driver config error fails closed BEFORE worktree add, creates zero sessions/dirs/branches,
                //    clears stagedWorktrees, and never leaks raw config text over the wire.
                const sentinel = "SENTINEL_FILTER_VALUE_DO_NOT_EXPOSE";
                let addCalled = false;

                setWorktreeGitForTest(async (cwd, args, options) => {
                    if (args[0] === "config") {
                        throw new GitError(`fatal: config read error ${sentinel}`, 128, false);
                    }

                    if (args.includes("worktree") && args.includes("add")) {
                        addCalled = true;
                    }

                    return await runGit(cwd, args, options);
                });

                const worktreesRoot = nodeB.app.managedStorage.root("worktrees");
                const entriesBefore = readdirSync(worktreesRoot);
                const branchesBefore = runGitSync(repoRoot, ["branch", "--list"]).trim();

                try {
                    await assert.rejects(
                        nodeA.app.peerClient().startSession(linkId, {
                            operationKey: formatPeerOperationKey(
                                Date.now(),
                                "driver-config-err-001",
                            ),
                            folder: "Repo",
                            model: ALLOWED_MODEL,
                            message: "must fail closed before checkout",
                            worktree: true,
                        }),
                        (err: unknown) => {
                            assert.ok(err instanceof PeerProtocolError);
                            assert.equal(err.status, 503);
                            assert.equal(err.message.includes(sentinel), false);

                            return true;
                        },
                    );
                } finally {
                    setWorktreeGitForTest();
                }

                assert.equal(addCalled, false, "must fail closed before git worktree add");
                assert.equal(
                    nodeB.app.sessions().length,
                    0,
                    "no session created on lookup failure",
                );
                assert.deepEqual(
                    readdirSync(worktreesRoot),
                    entriesBefore,
                    "no worktree directory created on lookup failure",
                );
                assert.equal(
                    runGitSync(repoRoot, ["branch", "--list"]).trim(),
                    branchesBefore,
                    "no branch created on lookup failure",
                );
                assert.equal(
                    (await nodeB.app.harness.snapshot(PeerAdmissionDoc, context))?.stagedWorktrees,
                    undefined,
                    "stagedWorktrees must be cleared when lookup fails before checkout",
                );

                // 2. Guarded orphan sweep NEVER deletes unpinned foreign directories or non-peer branches.
                const foreignName = "peer-foreign-unpinned";
                const foreignDir = join(worktreesRoot, foreignName);
                const foreignKeepFile = join(foreignDir, "keep.txt");

                mkdirSync(foreignDir, { recursive: true });
                writeFileSync(foreignKeepFile, "foreign-data\n", "utf8");
                await nodeB.app.peerMutations.admission.recordStagedWorktree({
                    name: foreignName,
                    branch: `pocket/${foreignName}`,
                    path: foreignDir,
                    source: repoRoot,
                    linkId,
                    durableKey: "b".repeat(64),
                    createdAtMs: Date.now(),
                });

                const foreignBranchName = "peer-bad-branch-entry";

                await nodeB.app.peerMutations.admission.recordStagedWorktree({
                    name: foreignBranchName,
                    branch: "main",
                    path: join(worktreesRoot, foreignBranchName),
                    source: repoRoot,
                    linkId,
                    durableKey: "c".repeat(64),
                    createdAtMs: Date.now(),
                });

                const cleaned = await nodeB.app.peerMutations.cleanupOrphanPeerWorktrees();

                assert.equal(cleaned, 0, "guarded orphan sweep must refuse foreign entries");
                assert.equal(
                    readFileSync(foreignKeepFile, "utf8"),
                    "foreign-data\n",
                    "foreign unpinned directory must remain untouched",
                );
                assert.match(
                    runGitSync(repoRoot, ["branch", "--list", "main"]),
                    /\bmain\b/,
                    "non-peer branch must never be deleted",
                );
            } finally {
                setWorktreeGitForTest();
                await releaseBag(bag);
            }
        },
    );

    test(
        "Windows and unverifiable owner/ACL withhold peer.worktree.v1 while permitting ordinary non-worktree peer sessions",
        { timeout: 45_000 },
        async () => {
            const bag: ResourceBag = { servers: [], apps: [], providers: [], cleanups: [] };

            try {
                const sandbox = mkdtempSync(join(root, "peer-wt-win-safety-"));
                const repoRoot = initGitRepo(join(sandbox, "repo"), {
                    "notes.txt": "ordinary-peer-session\n",
                });
                const nodeA = await openNode(bag, {
                    dataDir: join(sandbox, "data-a"),
                    cwd: join(sandbox, "cwd-a"),
                    displayName: "Client A",
                });
                const nodeB = await openNode(bag, {
                    dataDir: join(sandbox, "data-b"),
                    cwd: join(sandbox, "cwd-b"),
                    displayName: "Windows-Like B",
                });

                // 1. Direct checkWorktreeDestinationSafety checks for win32 and unverifiable POSIX owner.
                const winSafety = checkWorktreeDestinationSafety(nodeB.app.managedStorage, {
                    platform: "win32",
                });

                assert.equal(winSafety.safe, false);
                assert.match(winSafety.reason, /Windows/i);
                assert.match(winSafety.reason, /ACL|owner/i);
                assert.match(winSafety.reason, /ordinary/i);

                const noUidSafety = checkWorktreeDestinationSafety(nodeB.app.managedStorage, {
                    platform: "linux",
                    getuid: undefined,
                });

                assert.equal(noUidSafety.safe, false);
                assert.match(noUidSafety.reason, /ownership/i);

                const badUidSafety = checkWorktreeDestinationSafety(nodeB.app.managedStorage, {
                    platform: "linux",
                    getuid: () => -1,
                });

                assert.equal(badUidSafety.safe, false);

                const throwUidSafety = checkWorktreeDestinationSafety(nodeB.app.managedStorage, {
                    platform: "linux",
                    getuid: () => {
                        throw new Error("uid unavailable");
                    },
                });

                assert.equal(throwUidSafety.safe, false);

                // 2. End-to-end B server under simulated Windows (no ACL verification):
                //    - descriptor withholds peer.worktree.v1 while keeping all other peer capabilities
                //    - /api/peers reports exact worktreeSafety reason
                //    - ordinary non-worktree peer sessions pair and run normally
                //    - worktree: true fails closed without creating sessions or worktrees
                setWorktreeSafetyEnvForTest({ platform: "win32" });

                nodeB.app.enablePeers();
                const descRes = await fetch(`${nodeB.base}/peer/v1/descriptor`);

                assert.equal(descRes.status, 200);
                const desc = (await descRes.json()) as { capabilities: string[] };

                assert.equal(
                    desc.capabilities.includes(PEER_CAPABILITY_WORKTREE_V1),
                    false,
                    "peer.worktree.v1 must be withheld on Windows",
                );
                assert.equal(desc.capabilities.includes(PEER_CAPABILITY_SESSIONS_V1), true);
                assert.equal(desc.capabilities.includes(PEER_CAPABILITY_READ_V1), true);
                assert.equal(desc.capabilities.includes(PEER_CAPABILITY_AGENT_READ_V1), true);
                assert.equal(
                    desc.capabilities.includes(PEER_CAPABILITY_AGENT_ORCHESTRATE_V1),
                    true,
                );
                assert.equal(desc.capabilities.includes(PEER_CAPABILITY_APPROVE_V1), true);

                const mgmt = await apiJson(nodeB.base, nodeB.app.config.ownerToken, "/api/peers");

                assert.equal(mgmt.status, 200);
                assert.equal((mgmt.body.worktreeSafety as { safe: boolean }).safe, false);
                assert.match(
                    (mgmt.body.worktreeSafety as { reason: string }).reason,
                    /Windows.*ACL|owner/i,
                );

                // Pair ordinary Drive link (allowWorktree: true on ceiling still cannot activate worktree capability on B).
                const { linkId } = await pairTwoApps(nodeA.app, nodeB.app, nodeB.base, {
                    preset: "drive",
                    folders: ["Repo"],
                    folderBindings: { Repo: repoRoot },
                    allowAgents: true,
                    allowWorktree: true,
                });

                const discovered = await nodeA.app
                    .peerClient()
                    .listFolders(linkId, { refresh: true });

                assert.equal(discovered.canWorktree, false);
                assert.equal(discovered.folders[0]?.label, "Repo");
                assert.equal(discovered.folders[0]?.worktree, undefined);

                // Ordinary non-worktree peer start SUCCEEDS cleanly!
                const ordinary = await nodeA.app.peerClient().startSession(linkId, {
                    operationKey: formatPeerOperationKey(Date.now(), "win-ordinary-start-001"),
                    folder: "Repo",
                    model: ALLOWED_MODEL,
                    title: "Ordinary Peer Session",
                    message: "run ordinary non-worktree session",
                });

                assert.equal(ordinary.worktreeBranch, undefined);
                const ordinaryMeta = nodeB.app.sessionMeta(
                    ordinary.sessionId as unknown as ConversationId,
                );

                assert.equal(ordinaryMeta?.worktree, undefined);
                assert.equal(ordinaryMeta?.cwd, repoRoot);

                const sessionsBeforeWorktreeAttempt = nodeB.app.sessions().length;

                // Worktree start refused by A capability gate...
                await assert.rejects(
                    nodeA.app.peerClient().startSession(linkId, {
                        operationKey: formatPeerOperationKey(Date.now(), "win-wt-refused-a-001"),
                        folder: "Repo",
                        model: ALLOWED_MODEL,
                        message: "must refuse worktree on windows",
                        worktree: true,
                    }),
                    (err: unknown) => err instanceof PeerProtocolError && err.status === 400,
                );

                // ...AND refused directly on B with 503 STORAGE_DAMAGED if a peer sends worktree: true anyway.
                const serviceB = nodeB.app.peerService()!;
                const incoming = serviceB.getIncomingLink(linkId)!;

                await assert.rejects(
                    nodeB.app.peerMutations.startSession(
                        {
                            callerPeerId: incoming.peerId,
                            linkId,
                            role: "person",
                            service: serviceB,
                            expectedServiceGeneration: serviceB.generation,
                            expectedPolicyGeneration: serviceB.policyGeneration,
                        },
                        {
                            op: "start",
                            operationKey: formatPeerOperationKey(
                                Date.now(),
                                "win-wt-refused-b-001",
                            ),
                            payload: {
                                folder: "Repo",
                                model: ALLOWED_MODEL,
                                message: "must fail closed on B",
                                worktree: true,
                            },
                        },
                    ),
                    (err: unknown) =>
                        err instanceof PeerProtocolError &&
                        err.code === "STORAGE_DAMAGED" &&
                        err.status === 503,
                );

                assert.equal(
                    nodeB.app.sessions().length,
                    sessionsBeforeWorktreeAttempt,
                    "refused worktree attempts must create zero sessions",
                );

                // Also verify unverifiable POSIX owner (no getuid) withholds peer.worktree.v1 on live descriptor.
                setWorktreeSafetyEnvForTest({ platform: "linux", getuid: undefined });
                const noUidDesc = (await (
                    await fetch(`${nodeB.base}/peer/v1/descriptor`)
                ).json()) as { capabilities: string[] };

                assert.equal(noUidDesc.capabilities.includes(PEER_CAPABILITY_WORKTREE_V1), false);
                assert.equal(noUidDesc.capabilities.includes(PEER_CAPABILITY_SESSIONS_V1), true);
            } finally {
                setWorktreeSafetyEnvForTest();
                await releaseBag(bag);
            }
        },
    );
});
