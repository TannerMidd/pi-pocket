// Scoped owner-only remote Git revert and local-branch switch tests (M5 slice 2a).
// Covers:
// 1. EnvWorkspaceAccess write capability separation, strict canonical repo root, conservative
//    symlink/linked/bare/secret/submodule/conflict/rename/oversize refusals, rule 33 + driver
//    neutralization + gc/maintenance/submodule flags with inert fixtures, and exact pin checks.
// 2. Real loopback `127.0.0.1` `sshd` end-to-end tests: owner revert (modified, deleted, staged
//    new, untracked new with explicit consent) & local-branch switch, non-owner/guest/viewer/
//    scoped/peer/Windows/read-only-provider denial before SSH I/O, idle/driver/simultaneous
//    mutation locks, machine-generation stale refusal behind same cwd/providerToken, conflict
//    safety, cache invalidation, and audit logging.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    cpSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc } from "@earendil-works/pi-durable";
import { type ExecutionEnv, ExecutionError, err, ok } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { SessionsDoc, TurnsDoc } from "../src/server/docs.ts";
import { HttpError } from "../src/server/errors.ts";
import { createRemoteMachinesRuntime } from "../src/server/extensions/remote-machines/runtime.ts";
import { createHandler } from "../src/server/http.ts";
import {
    EnvWorkspaceAccess,
    parsePhysicalDirStatOutput,
    SAFE_REMOTE_GIT_FLAGS,
    type WorkspaceAccess,
    WorkspaceAccessError,
} from "../src/server/workspace-access.ts";
import {
    cleanUp,
    context,
    fakeTab,
    lastText,
    newSession,
    openApp,
    owner,
    root as helpersRoot,
    scriptedModel,
    until,
} from "./helpers.ts";
import { startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), `pocket-rww-${prefix}-`));

    tempDirs.push(dir);

    return realpathSync(dir);
}

const currentUser = userInfo().username;
const hostPlatform: "linux" | "darwin" | "android" =
    process.platform === "darwin" ? "darwin" : process.platform === "android" ? "android" : "linux";
const { fixture, skip: sshdSkip } = await startSshdOrSkip({ baseDir: helpersRoot });

function expectedPhysicalStatArgv(platform: string, canonicalRoot: string): readonly string[] {
    const dotGit = join(canonicalRoot, ".git");

    return platform === "darwin"
        ? ["/usr/bin/stat", "-f", "%d:%i:%Xp", "--", canonicalRoot, dotGit]
        : ["stat", "-c", "%d:%i:%f", "--", canonicalRoot, dotGit];
}

after(async () => {
    await fixture?.stop();

    for (const dir of tempDirs) {
        rmSync(dir, { recursive: true, force: true });
    }

    cleanUp();
});

function git(cwd: string, args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function gitInit(dir: string, branch = "main"): void {
    git(dir, ["init", "-q", "-b", branch]);
    git(dir, ["config", "user.name", "Test User"]);
    git(dir, ["config", "user.email", "test@example.invalid"]);
}

function gitCommitAll(dir: string, message: string): string {
    git(dir, ["add", "-A"]);
    git(dir, [
        "-c",
        "user.name=Test User",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-q",
        "-m",
        message,
    ]);

    return git(dir, ["rev-parse", "HEAD"]).trim();
}

async function startHttpServer(app: Awaited<ReturnType<typeof openApp>>): Promise<{
    readonly server: Server;
    readonly baseUrl: string;
    close(): Promise<void>;
}> {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return {
        server,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
            new Promise<void>((resolve, reject) => {
                server.closeAllConnections?.();
                server.close((error) => (error ? reject(error) : resolve()));
            }),
    };
}

function makeLatch(): {
    readonly entered: Promise<void>;
    enter(): void;
    wait(): Promise<void>;
    release(): void;
} {
    let markEntered!: () => void;
    let releaseWait!: () => void;
    const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        releaseWait = resolve;
    });

    return {
        entered,
        enter: () => markEntered(),
        wait: () => gate,
        release: () => releaseWait(),
    };
}

test("EnvWorkspaceAccess write capability separation, canonical root, conservative edge cases, rule 33 + maintenance/submodule neutralization, and exact pins", async () => {
    const outer = makeTempDir("adapter");
    const repo = join(outer, "repo");
    const linkedWt = join(outer, "linked-wt");
    const bareRepo = join(outer, "bare.git");
    const symlinkGitRepo = join(outer, "symlink-git-repo");
    const outsideTarget = join(outer, "outside.txt");
    const subRepoSource = join(outer, "sub-source");
    const superRepo = join(outer, "super-repo");

    mkdirSync(join(repo, "sub"), { recursive: true });
    mkdirSync(bareRepo, { recursive: true });
    mkdirSync(symlinkGitRepo, { recursive: true });
    mkdirSync(subRepoSource, { recursive: true });
    mkdirSync(superRepo, { recursive: true });
    writeFileSync(outsideTarget, "outside secret\n");

    gitInit(repo, "main");
    writeFileSync(join(repo, "README.md"), "readme v1\n");
    writeFileSync(join(repo, "sub", "app.txt"), "app v1\n");
    writeFileSync(join(repo, "delete-me.txt"), "tracked v1\n");
    writeFileSync(join(repo, "rename-from.txt"), "rename content\n");
    symlinkSync("README.md", join(repo, "tracked-link"));
    gitCommitAll(repo, "initial commit");

    // Create a second local branch and a linked worktree on a third branch.
    git(repo, ["checkout", "-q", "-b", "feature/alpha"]);
    writeFileSync(join(repo, "README.md"), "readme feature\n");
    gitCommitAll(repo, "feature commit");
    git(repo, ["checkout", "-q", "main"]);
    git(repo, ["worktree", "add", "-q", "-b", "wt-branch", linkedWt]);

    // Bare repository fixture.
    git(bareRepo, ["init", "-q", "--bare"]);

    // Symlink `.git` fixture.
    gitInit(symlinkGitRepo, "main");
    writeFileSync(join(symlinkGitRepo, "a.txt"), "a\n");
    gitCommitAll(symlinkGitRepo, "init");
    const externalGitDir = join(outer, "external-git-dir");

    execFileSync("mv", [join(symlinkGitRepo, ".git"), externalGitDir]);
    symlinkSync(externalGitDir, join(symlinkGitRepo, ".git"));
    writeFileSync(join(symlinkGitRepo, "a.txt"), "a modified\n");

    // Submodule fixture (gitlink 160000 + superproject).
    gitInit(subRepoSource, "main");
    writeFileSync(join(subRepoSource, "lib.txt"), "lib v1\n");
    gitCommitAll(subRepoSource, "sub init");
    gitInit(superRepo, "main");
    writeFileSync(join(superRepo, "top.txt"), "top v1\n");
    gitCommitAll(superRepo, "super init");
    git(superRepo, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "-q",
        "add",
        subRepoSource,
        "vendor/sub",
    ]);
    gitCommitAll(superRepo, "add submodule");
    writeFileSync(join(superRepo, "vendor", "sub", "lib.txt"), "lib v2\n");
    gitCommitAll(join(superRepo, "vendor", "sub"), "advance submodule");

    // Commit `.gitattributes` BEFORE configuring inert hostile drivers/hooks so setup commits don't invoke them.
    writeFileSync(join(repo, ".gitattributes"), "*.txt filter=inert diff=inert\n");
    gitCommitAll(repo, "add inert attributes");
    git(repo, ["config", "core.fsmonitor", "/nonexistent-inert-fsmonitor"]);
    git(repo, ["config", "core.hooksPath", "/nonexistent-inert-hooks"]);
    git(repo, ["config", "diff.external", "/nonexistent-inert-diff"]);
    git(repo, ["config", "filter.inert.clean", "/nonexistent-inert-clean"]);
    git(repo, ["config", "filter.inert.smudge", "/nonexistent-inert-smudge"]);
    git(repo, ["config", "diff.inert.textconv", "/nonexistent-inert-textconv"]);
    git(repo, ["config", "gc.auto", "1"]);
    git(repo, ["config", "maintenance.auto", "true"]);
    git(repo, ["config", "submodule.recurse", "true"]);

    // Spy on exec argv and remove calls.
    const recordedGitArgvs: string[][] = [];
    const recordedStatArgvs: string[][] = [];
    const recordedRemovals: { path: string; recursive?: boolean }[] = [];
    const baseEnv = new NodeExecutionEnv({ cwd: repo });
    const spyEnv: ExecutionEnv = new Proxy(baseEnv, {
        get(target, prop) {
            if (prop === "exec") {
                return (
                    command: string | readonly string[],
                    options: Parameters<ExecutionEnv["exec"]>[1],
                    ctx: Parameters<ExecutionEnv["exec"]>[2],
                ) => {
                    if (Array.isArray(command) && command[0] === "git") {
                        recordedGitArgvs.push([...command]);
                    } else if (
                        Array.isArray(command) &&
                        (command[0] === "stat" || command[0] === "/usr/bin/stat")
                    ) {
                        recordedStatArgvs.push([...command]);
                    }

                    return target.exec(command, options, ctx);
                };
            }

            if (prop === "remove") {
                return (
                    path: string,
                    options: Parameters<ExecutionEnv["remove"]>[1],
                    ctx: Parameters<ExecutionEnv["remove"]>[2],
                ) => {
                    recordedRemovals.push({ path, recursive: options?.recursive });

                    return target.remove(path, options, ctx);
                };
            }

            const value = Reflect.get(target, prop, target) as unknown;

            return typeof value === "function"
                ? (value as (...args: unknown[]) => unknown).bind(target)
                : value;
        },
    });

    // 1. Default EnvWorkspaceAccess keeps BOTH write capabilities disabled.
    const readOnlyAccess = new EnvWorkspaceAccess({
        env: spyEnv,
        rootPath: repo,
        platform: hostPlatform,
    });

    assert.deepEqual(readOnlyAccess.writeCapabilities, {
        revertChange: false,
        switchLocalBranch: false,
        uploadFile: false,
    });
    await assert.rejects(
        () => readOnlyAccess.gitRevertPreflight("sub/app.txt"),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "unsupported_operation",
    );
    await assert.rejects(
        () => readOnlyAccess.gitSwitchBranchPreflight("feature/alpha"),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "unsupported_operation",
    );

    // 2. Capability separation: revert-only refuses branch switch; switch-only refuses revert.
    const revertOnly = new EnvWorkspaceAccess({
        env: spyEnv,
        rootPath: repo,
        platform: hostPlatform,
        allowWrites: { revertChange: true },
    });

    assert.deepEqual(revertOnly.writeCapabilities, {
        revertChange: true,
        switchLocalBranch: false,
        uploadFile: false,
    });
    await assert.rejects(
        () => revertOnly.gitSwitchBranchPreflight("feature/alpha"),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "unsupported_operation",
    );

    const switchOnly = new EnvWorkspaceAccess({
        env: spyEnv,
        rootPath: repo,
        platform: hostPlatform,
        allowWrites: { switchLocalBranch: true },
    });

    assert.deepEqual(switchOnly.writeCapabilities, {
        revertChange: false,
        switchLocalBranch: true,
        uploadFile: false,
    });
    await assert.rejects(
        () => switchOnly.gitRevertPreflight("sub/app.txt"),
        (error: unknown) =>
            error instanceof WorkspaceAccessError && error.code === "unsupported_operation",
    );

    // 3. Subfolder of a git repo must refuse BOTH revert and branch switch (no ancestor/sibling mutation).
    writeFileSync(join(repo, "sub", "app.txt"), "app v2\n");
    const subAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: join(repo, "sub") }),
        rootPath: join(repo, "sub"),
        platform: hostPlatform,
        allowWrites: { revertChange: true, switchLocalBranch: true },
    });
    const subRevertPre = await subAccess.gitRevertPreflight("app.txt");

    assert.equal(subRevertPre.supported, false);
    assert.match(subRevertPre.reason ?? "", /repository root/i);
    const subBranchPre = await subAccess.gitSwitchBranchPreflight("feature/alpha");

    assert.equal(subBranchPre.supported, false);
    assert.match(subBranchPre.reason ?? "", /repository root/i);

    // 4. Linked worktree, bare repo, symlink `.git`, and submodule checkout are conservatively refused.
    writeFileSync(join(linkedWt, "README.md"), "wt modified\n");
    const wtAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: linkedWt }),
        rootPath: linkedWt,
        platform: hostPlatform,
        allowWrites: { revertChange: true, switchLocalBranch: true },
    });
    const wtPre = await wtAccess.gitRevertPreflight("README.md");

    assert.equal(wtPre.supported, false);
    assert.match(wtPre.reason ?? "", /linked worktrees/i);

    const bareAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: bareRepo }),
        rootPath: bareRepo,
        platform: hostPlatform,
        allowWrites: { revertChange: true, switchLocalBranch: true },
    });

    // `safe.bareRepository=explicit` refuses bare repositories outright (`not_repository`).
    await assert.rejects(
        () => bareAccess.gitSwitchBranchPreflight("main"),
        (error: unknown) =>
            error instanceof WorkspaceAccessError &&
            (error.code === "not_repository" || error.code === "unsupported_operation"),
    );

    const symGitAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: symlinkGitRepo }),
        rootPath: symlinkGitRepo,
        platform: hostPlatform,
        allowWrites: { revertChange: true, switchLocalBranch: true },
    });
    const symGitPre = await symGitAccess.gitRevertPreflight("a.txt");

    assert.equal(symGitPre.supported, false);
    assert.match(symGitPre.reason ?? "", /symbolic-link \.git/i);

    // Submodule checkout itself AND gitlink entry inside superproject.
    const subCheckoutAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: join(superRepo, "vendor", "sub") }),
        rootPath: join(superRepo, "vendor", "sub"),
        platform: hostPlatform,
        allowWrites: { revertChange: true, switchLocalBranch: true },
    });

    assert.equal((await subCheckoutAccess.gitSwitchBranchPreflight("main")).supported, false);

    const superAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: superRepo }),
        rootPath: superRepo,
        platform: hostPlatform,
        allowWrites: { revertChange: true, switchLocalBranch: true },
    });
    const gitlinkPre = await superAccess.gitRevertPreflight("vendor/sub");

    assert.equal(gitlinkPre.supported, false);
    assert.match(gitlinkPre.reason ?? "", /submodule/i);

    // 5. Conservative file-level withholding on `repo`:
    const auditEvents: { operation: string; subject: string; ok: boolean }[] = [];
    const rwAccess = new EnvWorkspaceAccess({
        env: spyEnv,
        rootPath: repo,
        platform: hostPlatform,
        allowWrites: { revertChange: true, switchLocalBranch: true },
        onWriteAudit: (ev) => auditEvents.push(ev),
    });

    // 5a. Secret file refused with `forbidden`.
    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    await assert.rejects(
        () => rwAccess.gitRevertPreflight(".env"),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "forbidden",
    );
    unlinkSync(join(repo, ".env"));

    // 5b. Untracked symlink, tracked symlink change, and symlinked ancestor directory refused.
    symlinkSync(outsideTarget, join(repo, "bad-link"));
    const untrackSymPre = await rwAccess.gitRevertPreflight("bad-link");

    assert.equal(untrackSymPre.supported, false);
    assert.match(untrackSymPre.reason ?? "", /symbolic links/i);
    unlinkSync(join(repo, "bad-link"));

    unlinkSync(join(repo, "tracked-link"));
    symlinkSync("sub/app.txt", join(repo, "tracked-link"));
    const trackedSymPre = await rwAccess.gitRevertPreflight("tracked-link");

    assert.equal(trackedSymPre.supported, false);
    assert.match(trackedSymPre.reason ?? "", /symbolic links/i);
    git(repo, [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "filter.inert.clean=",
        "-c",
        "filter.inert.smudge=",
        "checkout",
        "--",
        "tracked-link",
    ]);

    // 5c. Renamed file withheld.
    git(repo, [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "filter.inert.clean=",
        "-c",
        "filter.inert.smudge=",
        "mv",
        "rename-from.txt",
        "rename-to.txt",
    ]);
    const renamePre = await rwAccess.gitRevertPreflight("rename-to.txt");

    assert.equal(renamePre.supported, false);
    assert.match(renamePre.reason ?? "", /renamed/i);
    git(repo, [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "filter.inert.clean=",
        "-c",
        "filter.inert.smudge=",
        "mv",
        "rename-to.txt",
        "rename-from.txt",
    ]);

    // 5d. Untracked (`??`), staged newly added (`A `), and partially staged newly added (`AM`)
    //     files are ALL withheld in preflight and refused in dispatch with zero index/file effects.
    writeFileSync(join(repo, "untracked-only.txt"), "brand new untracked\n");
    const untrackedPre = await rwAccess.gitRevertPreflight("untracked-only.txt");

    assert.equal(untrackedPre.supported, false);
    assert.equal(untrackedPre.pin, undefined);
    assert.match(untrackedPre.reason ?? "", /untracked.*not supported/i);

    writeFileSync(join(repo, "staged-add.txt"), "staged v1\n");
    git(repo, [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "filter.inert.clean=",
        "-c",
        "filter.inert.smudge=",
        "add",
        "staged-add.txt",
    ]);
    const stagedAddPre = await rwAccess.gitRevertPreflight("staged-add.txt");

    assert.equal(stagedAddPre.supported, false);
    assert.equal(stagedAddPre.pin, undefined);
    assert.match(stagedAddPre.reason ?? "", /newly added.*not supported/i);

    // Partially staged newly added file (`AM`): staged v1 in index, modified to v2 on disk.
    writeFileSync(join(repo, "partial-add.txt"), "partial v1\n");
    git(repo, [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "filter.inert.clean=",
        "-c",
        "filter.inert.smudge=",
        "add",
        "partial-add.txt",
    ]);
    writeFileSync(join(repo, "partial-add.txt"), "partial v2 worktree\n");
    const partialAddPre = await rwAccess.gitRevertPreflight("partial-add.txt");

    assert.equal(partialAddPre.supported, false);
    assert.equal(partialAddPre.pin, undefined);
    assert.match(partialAddPre.reason ?? "", /newly added.*not supported/i);

    // Old-style pins (with `kind: "new"`/`"added"`, `headBlob: null`, `deleteUntracked: true`)
    // AND forged tracked-looking pins targeting actual untracked/staged/partially-staged adds
    // must all fail closed with ZERO `env.remove` calls, ZERO `git rm`, and ZERO index/file changes!
    const statusBeforeRefusals = git(repo, [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "filter.inert.clean=",
        "-c",
        "filter.inert.smudge=",
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
    ]);
    const currentHeadSha = git(repo, ["rev-parse", "HEAD"]).trim();

    for (const [targetPath, oldKind, oldStatus] of [
        ["untracked-only.txt", "new", "??"],
        ["staged-add.txt", "added", "A "],
        ["partial-add.txt", "added", "AM"],
    ] as const) {
        await assert.rejects(
            () =>
                rwAccess.gitRevertChange({
                    pin: {
                        repoId: "legacy-v1-repo-id",
                        headRef: "refs/heads/main",
                        headSha: currentHeadSha,
                        path: targetPath,
                        statusCode: oldStatus,
                        kind: oldKind as unknown as "modified",
                        headBlob: null as unknown as string,
                        indexBlob: null,
                        worktreeVersion: "10:1",
                        worktreeSha256: "a".repeat(64),
                    },
                    ...({ deleteUntracked: true } as Record<string, unknown>),
                }),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "unsupported_operation",
        );

        // Even a forged pin claiming `kind: "modified"` with a non-null `headBlob` is refused!
        await assert.rejects(
            () =>
                rwAccess.gitRevertChange({
                    pin: {
                        repoId: "forged-repo-id",
                        headRef: "refs/heads/main",
                        headSha: currentHeadSha,
                        path: targetPath,
                        statusCode: " M",
                        kind: "modified",
                        headBlob: "b".repeat(40),
                        indexBlob: null,
                        worktreeVersion: "10:1",
                        worktreeSha256: "a".repeat(64),
                    },
                }),
            (error: unknown) =>
                error instanceof WorkspaceAccessError && error.code === "unsupported_operation",
        );
    }

    assert.equal(recordedRemovals.length, 0, "remote revert must never call env.remove");
    assert.equal(
        recordedGitArgvs.some((argv) => argv.includes("rm")),
        false,
        "remote revert must never run git rm",
    );
    assert.equal(readFileSync(join(repo, "untracked-only.txt"), "utf8"), "brand new untracked\n");
    assert.equal(readFileSync(join(repo, "staged-add.txt"), "utf8"), "staged v1\n");
    assert.equal(readFileSync(join(repo, "partial-add.txt"), "utf8"), "partial v2 worktree\n");
    assert.equal(
        git(repo, [
            "-c",
            "core.fsmonitor=false",
            "-c",
            "filter.inert.clean=",
            "-c",
            "filter.inert.smudge=",
            "status",
            "--porcelain=v1",
            "--untracked-files=all",
        ]),
        statusBeforeRefusals,
        "refused new/staged/partially-staged adds must leave both index and worktree unchanged",
    );

    // Clean up new-file test fixtures from the disposable repo before branch switch checks.
    git(repo, [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "filter.inert.clean=",
        "-c",
        "filter.inert.smudge=",
        "rm",
        "--cached",
        "-q",
        "-f",
        "--",
        "staged-add.txt",
        "partial-add.txt",
    ]);
    unlinkSync(join(repo, "untracked-only.txt"));
    unlinkSync(join(repo, "staged-add.txt"));
    unlinkSync(join(repo, "partial-add.txt"));

    // 5e. Branch checked out in another worktree refused.
    const wtBranchPre = await rwAccess.gitSwitchBranchPreflight("wt-branch");

    assert.equal(wtBranchPre.supported, false);
    assert.match(wtBranchPre.reason ?? "", /another worktree/i);

    // 6. Stale pin refusals & tracked single-file restore & conflict safety.
    const appPre = await rwAccess.gitRevertPreflight("sub/app.txt");

    assert.equal(appPre.supported, true);
    assert.ok(appPre.pin);

    // Mutate file on disk after preflight -> stale refusal.
    writeFileSync(join(repo, "sub", "app.txt"), "app v3 mutated\n");
    await assert.rejects(
        () => rwAccess.gitRevertChange({ pin: appPre.pin! }),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "stale",
    );

    // Fresh preflight -> revert succeeds and restores HEAD content.
    const appPre2 = await rwAccess.gitRevertPreflight("sub/app.txt");

    assert.equal(appPre2.supported, true);
    const reverted = await rwAccess.gitRevertChange({ pin: appPre2.pin! });

    assert.equal(reverted.deleted, false);
    assert.equal(readFileSync(join(repo, "sub", "app.txt"), "utf8"), "app v1\n");
    assert.equal(recordedRemovals.length, 0);

    // Verify bounded `stat` argv was used (no shell interpolation) and NO `rev-list --max-parents=0` walk ran!
    assert.ok(recordedStatArgvs.length > 0, "physical repo identity must invoke fixed stat argv");

    for (const argv of recordedStatArgvs) {
        assert.deepEqual(argv, expectedPhysicalStatArgv(hostPlatform, repo));
    }

    assert.equal(
        recordedGitArgvs.some((argv) => argv.includes("rev-list")),
        false,
        "physical repo identity must not walk commit history with rev-list",
    );

    // Conflicting branch switch refused cleanly without --force; working tree preserved.
    writeFileSync(join(repo, "README.md"), "local conflicting edit\n");
    const conflictPre = await rwAccess.gitSwitchBranchPreflight("feature/alpha");

    assert.equal(conflictPre.supported, true);
    assert.equal(conflictPre.changedCount, 1);
    await assert.rejects(
        () => rwAccess.gitSwitchLocalBranch({ pin: conflictPre.pin! }),
        (error: unknown) =>
            error instanceof WorkspaceAccessError &&
            error.code === "conflict" &&
            /would be overwritten/i.test(error.message) &&
            !error.message.includes("/nonexistent-inert"),
    );
    assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "local conflicting edit\n");
    assert.equal(git(repo, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");

    // Revert README.md, advance `feature/alpha` after preflight -> stale refusal; fresh preflight -> switch succeeds!
    const readmePre = await rwAccess.gitRevertPreflight("README.md");

    await rwAccess.gitRevertChange({ pin: readmePre.pin! });
    const switchPre = await rwAccess.gitSwitchBranchPreflight("feature/alpha");

    assert.equal(switchPre.supported, true);
    // Advance target branch via commit on a detached/temp ref update (`update-ref` isn't needed; make a commit on main? Better: move feature/alpha to HEAD!).
    const mainSha = git(repo, ["rev-parse", "HEAD"]).trim();

    git(repo, ["-c", "core.fsmonitor=false", "branch", "-f", "feature/alpha", mainSha]);
    await assert.rejects(
        () => rwAccess.gitSwitchLocalBranch({ pin: switchPre.pin! }),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "stale",
    );

    const switchPre2 = await rwAccess.gitSwitchBranchPreflight("feature/alpha");
    const switched = await rwAccess.gitSwitchLocalBranch({ pin: switchPre2.pin! });

    assert.equal(switched.branch, "feature/alpha");
    assert.equal(switched.previousBranch, "main");
    assert.equal(git(repo, ["symbolic-ref", "--short", "HEAD"]).trim(), "feature/alpha");

    // Verify EVERY recorded git argv carried all SAFE_REMOTE_GIT_FLAGS (incl. gc.auto=0, maintenance.auto=false, fetch.recurseSubmodules=false).
    assert.ok(recordedGitArgvs.length > 0);

    for (const argv of recordedGitArgvs) {
        assert.equal(argv[0], "git");

        for (let i = 0; i < SAFE_REMOTE_GIT_FLAGS.length; i += 1) {
            assert.equal(argv[i + 1], SAFE_REMOTE_GIT_FLAGS[i]);
        }
    }

    assert.ok(
        auditEvents.some((ev) => ev.operation === "git-revert" && ev.ok),
        "revert dispatch emits audit event",
    );
    assert.ok(
        auditEvents.some((ev) => ev.operation === "git-switch-branch" && ev.ok),
        "branch switch dispatch emits audit event",
    );
});

test("physical remote repo identity: strict stat parser, fail-closed platforms/errors, darwin BSD stat argv, and same-path identical-history checkout swap rejection", async () => {
    // 1. Strict parser unit checks (GNU and BSD hex mode formats).
    assert.deepEqual(parsePhysicalDirStatOutput("52:1001:41ed\n52:1002:41ed\n"), {
        root: { dev: "52", ino: "1001" },
        dotGit: { dev: "52", ino: "1002" },
    });
    assert.deepEqual(parsePhysicalDirStatOutput("-1234:999:000041ed\n-1234:1000:41c0\n"), {
        root: { dev: "-1234", ino: "999" },
        dotGit: { dev: "-1234", ino: "1000" },
    });
    assert.deepEqual(parsePhysicalDirStatOutput("16777234:1001:41ED\n16777234:1002:41C0\n"), {
        root: { dev: "16777234", ino: "1001" },
        dotGit: { dev: "16777234", ino: "1002" },
    });
    // Symlink (`a1ff`), regular file (`81a4`), identical root/.git inode, extra lines, CR/NUL, garbage -> undefined.
    assert.equal(parsePhysicalDirStatOutput("52:1001:41ed\n52:1002:a1ff\n"), undefined);
    assert.equal(parsePhysicalDirStatOutput("52:1001:81a4\n52:1002:41ed\n"), undefined);
    assert.equal(parsePhysicalDirStatOutput("52:1001:41ed\n52:1001:41ed\n"), undefined);
    assert.equal(parsePhysicalDirStatOutput("52:1001:41ed\n"), undefined);
    assert.equal(
        parsePhysicalDirStatOutput("52:1001:41ed\n52:1002:41ed\n52:1003:41ed\n"),
        undefined,
    );
    assert.equal(parsePhysicalDirStatOutput("52:1001:41ed\r\n52:1002:41ed\r\n"), undefined);
    assert.equal(parsePhysicalDirStatOutput("not:valid:output\n52:1002:41ed\n"), undefined);

    // 2. Build a disposable repo + a separate identical-history clone at a sibling path.
    const outer = makeTempDir("phys-id");
    const checkoutPath = join(outer, "checkout");
    const replacementCopy = join(outer, "replacement-copy");
    const parkedOld = join(outer, "parked-old");

    mkdirSync(checkoutPath, { recursive: true });
    gitInit(checkoutPath, "main");
    writeFileSync(join(checkoutPath, "app.txt"), "v1\n");
    gitCommitAll(checkoutPath, "initial commit");
    git(checkoutPath, ["checkout", "-q", "-b", "other"]);
    writeFileSync(join(checkoutPath, "other.txt"), "other branch\n");
    gitCommitAll(checkoutPath, "other commit");
    git(checkoutPath, ["checkout", "-q", "main"]);
    writeFileSync(join(checkoutPath, "app.txt"), "v2 modified\n");

    // Create a physically separate checkout with the exact same commit history, branches, and modified content.
    cpSync(checkoutPath, replacementCopy, { recursive: true });

    const baseEnv = new NodeExecutionEnv({ cwd: checkoutPath });

    // 3. Unknown/omitted platform fails closed (never falls back to path/history).
    const unknownPlatAccess = new EnvWorkspaceAccess({
        env: baseEnv,
        rootPath: checkoutPath,
        allowWrites: { revertChange: true, switchLocalBranch: true },
    });
    const unknownPlatPre = await unknownPlatAccess.gitRevertPreflight("app.txt");

    assert.equal(unknownPlatPre.supported, false);
    assert.match(unknownPlatPre.reason ?? "", /physical identity/i);

    // 4. Failing/unparseable `stat` fails closed on both Linux and darwin (no platform relaxation).
    for (const platform of ["linux", "darwin"] as const) {
        const seenStatArgs: string[][] = [];
        const brokenStatEnv: ExecutionEnv = new Proxy(baseEnv, {
            get(target, prop) {
                if (prop === "exec") {
                    return (
                        command: string | readonly string[],
                        options: Parameters<ExecutionEnv["exec"]>[1],
                        ctx: Parameters<ExecutionEnv["exec"]>[2],
                    ) => {
                        if (
                            Array.isArray(command) &&
                            (command[0] === "stat" || command[0] === "/usr/bin/stat")
                        ) {
                            seenStatArgs.push([...command]);

                            return Promise.resolve({ ok: true as const, value: { exitCode: 1 } });
                        }

                        return target.exec(command, options, ctx);
                    };
                }

                const value = Reflect.get(target, prop, target) as unknown;

                return typeof value === "function"
                    ? (value as (...args: unknown[]) => unknown).bind(target)
                    : value;
            },
        });
        const brokenAccess = new EnvWorkspaceAccess({
            env: brokenStatEnv,
            rootPath: checkoutPath,
            platform,
            allowWrites: { revertChange: true, switchLocalBranch: true },
        });
        const pre = await brokenAccess.gitSwitchBranchPreflight("other");

        assert.equal(pre.supported, false);
        assert.match(pre.reason ?? "", /physical identity/i);
        assert.equal(seenStatArgs.length, 1);
        assert.deepEqual(seenStatArgs[0], expectedPhysicalStatArgv(platform, checkoutPath));

        // Deterministic emulated success path for BOTH Linux GNU stat and darwin BSD stat argv/output.
        const emulatedStatArgs: string[][] = [];
        const syntheticStatOutput =
            platform === "darwin"
                ? "16777234:2001:41ED\n16777234:2002:41C0\n"
                : "52:1001:41ed\n52:1002:41ed\n";
        const emulatedStatEnv: ExecutionEnv = new Proxy(baseEnv, {
            get(target, prop) {
                if (prop === "exec") {
                    return (
                        command: string | readonly string[],
                        options: Parameters<ExecutionEnv["exec"]>[1],
                        ctx: Parameters<ExecutionEnv["exec"]>[2],
                    ) => {
                        if (
                            Array.isArray(command) &&
                            (command[0] === "stat" || command[0] === "/usr/bin/stat")
                        ) {
                            emulatedStatArgs.push([...command]);
                            options?.onOutput?.(syntheticStatOutput, ctx ?? context, {
                                stream: "stdout",
                            });

                            return Promise.resolve({ ok: true as const, value: { exitCode: 0 } });
                        }

                        return target.exec(command, options, ctx);
                    };
                }

                const value = Reflect.get(target, prop, target) as unknown;

                return typeof value === "function"
                    ? (value as (...args: unknown[]) => unknown).bind(target)
                    : value;
            },
        });
        const emulatedAccess = new EnvWorkspaceAccess({
            env: emulatedStatEnv,
            rootPath: checkoutPath,
            platform,
            allowWrites: { revertChange: true, switchLocalBranch: true },
        });
        const emulatedPre = await emulatedAccess.gitSwitchBranchPreflight("other");

        assert.equal(emulatedPre.supported, true);
        assert.ok(emulatedPre.pin?.repoId);
        assert.equal(emulatedStatArgs.length, 1);
        assert.deepEqual(emulatedStatArgs[0], expectedPhysicalStatArgv(platform, checkoutPath));
    }

    // 5. Preflight on original checkout, swap in the physically separate identical-history checkout
    //    at the exact same path -> BOTH revert AND branch switch fail closed with `stale` without
    //    modifying the replacement checkout! (Uses real host `stat` with zero emulation.)
    const access = new EnvWorkspaceAccess({
        env: baseEnv,
        rootPath: checkoutPath,
        platform: hostPlatform,
        allowWrites: { revertChange: true, switchLocalBranch: true },
    });
    const revertPreBeforeSwap = await access.gitRevertPreflight("app.txt");
    const branchPreBeforeSwap = await access.gitSwitchBranchPreflight("other");

    assert.equal(revertPreBeforeSwap.supported, true);
    assert.equal(branchPreBeforeSwap.supported, true);
    assert.ok(revertPreBeforeSwap.pin);
    assert.ok(branchPreBeforeSwap.pin);
    assert.equal(revertPreBeforeSwap.pin.repoId, branchPreBeforeSwap.pin.repoId);

    // Swap in the separate checkout with identical history & identical file contents at the same path.
    renameSync(checkoutPath, parkedOld);
    renameSync(replacementCopy, checkoutPath);

    await assert.rejects(
        () => access.gitRevertChange({ pin: revertPreBeforeSwap.pin! }),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "stale",
    );
    await assert.rejects(
        () => access.gitSwitchLocalBranch({ pin: branchPreBeforeSwap.pin! }),
        (error: unknown) => error instanceof WorkspaceAccessError && error.code === "stale",
    );

    // Replacement checkout must be completely untouched.
    assert.equal(readFileSync(join(checkoutPath, "app.txt"), "utf8"), "v2 modified\n");
    assert.equal(git(checkoutPath, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");

    // Fresh preflight against the replacement checkout produces a distinct physical `repoId`.
    const revertPreAfterSwap = await access.gitRevertPreflight("app.txt");

    assert.equal(revertPreAfterSwap.supported, true);
    assert.notEqual(revertPreAfterSwap.pin?.repoId, revertPreBeforeSwap.pin.repoId);
});

test(
    "real loopback sshd: owner revert & local-branch switch, full denial matrix, generation/cwd stale refusal, idle/driver/concurrency locks, and cache/audit coherence",
    { skip: sshdSkip ?? false },
    async () => {
        assert.ok(fixture);

        const outer = makeTempDir("sshd-e2e");
        const repoDir = join(outer, "repo");

        mkdirSync(join(repoDir, "sub"), { recursive: true });
        gitInit(repoDir, "main");
        writeFileSync(join(repoDir, "README.md"), "ssh readme v1\n");
        writeFileSync(join(repoDir, "sub", "hello.txt"), "hello v1\n");
        writeFileSync(join(repoDir, "gone.txt"), "restore me\n");
        gitCommitAll(repoDir, "initial");

        // Create a second local branch and a remote-tracking ref (without network).
        git(repoDir, ["checkout", "-q", "-b", "feature/beta"]);
        writeFileSync(join(repoDir, "README.md"), "ssh readme beta\n");
        gitCommitAll(repoDir, "beta commit");
        const betaSha = git(repoDir, ["rev-parse", "HEAD"]).trim();

        git(repoDir, ["update-ref", "refs/remotes/origin/remote-only", betaSha]);
        git(repoDir, ["checkout", "-q", "main"]);

        // Seed uncommitted changes: modified tracked, deleted tracked, staged new, partially staged new (`AM`), untracked new.
        writeFileSync(join(repoDir, "sub", "hello.txt"), "hello v2\n");
        unlinkSync(join(repoDir, "gone.txt"));
        writeFileSync(join(repoDir, "staged-new.txt"), "staged new content\n");
        git(repoDir, ["add", "staged-new.txt"]);
        writeFileSync(join(repoDir, "partial-staged-new.txt"), "partial staged v1\n");
        git(repoDir, ["add", "partial-staged-new.txt"]);
        writeFileSync(join(repoDir, "partial-staged-new.txt"), "partial staged v2\n");
        writeFileSync(join(repoDir, "untracked-new.txt"), "untracked content\n");

        const app = await openApp(scriptedModel(), join(helpersRoot, "data-rww-sshd"));
        const http = await startHttpServer(app);
        const runtime = createRemoteMachinesRuntime({
            dataDir: app.dataDir,
            redactHidden: (text, conversationId) => app.hidden.replace(text, conversationId),
            cwdOf: (conversationId) => app.cwdOf(conversationId),
        });
        const removeSsh = app.registerWorkspaceProvider("ssh", runtime.provider);

        // Also register a read-only custom scheme (`ro://`) that implements `workspaceAccess` WITHOUT write opt-in.
        const removeRo = app.registerWorkspaceProvider("ro", {
            isolated: true,
            env: () => new NodeExecutionEnv({ cwd: repoDir }),
            resolveCwd: async (cwd) => cwd,
            describe: () => ({ platform: hostPlatform, displayPath: repoDir }),
            workspaceAccess: () =>
                new EnvWorkspaceAccess({
                    env: new NodeExecutionEnv({ cwd: repoDir }),
                    rootPath: repoDir,
                    platform: hostPlatform,
                }),
        });

        const apiGet = (token: string, path: string) =>
            fetch(`${http.baseUrl}${path}`, {
                headers: { authorization: `Bearer ${token}`, connection: "close" },
            });
        const apiPost = (token: string, path: string, body: unknown) =>
            fetch(`${http.baseUrl}${path}`, {
                method: "POST",
                headers: {
                    authorization: `Bearer ${token}`,
                    "content-type": "application/json",
                    "x-pocket": "1",
                    connection: "close",
                },
                body: JSON.stringify(body),
            });

        try {
            const me = owner(app);
            const guest = app.config.addUser("Guest", "guest");
            const viewer = app.config.addUser("Viewer", "viewer");

            await runtime.registry.add({
                mode: "managed",
                id: "box",
                name: "Loopback Box",
                host: "127.0.0.1",
                port: fixture.port,
                user: currentUser,
                identityFile: fixture.userKeyFile,
                enabled: true,
            });
            await runtime.registry.setPlatform("box", {
                platform: hostPlatform,
                arch: process.arch === "arm64" ? "arm64" : "x64",
                home: fixture.home,
            });
            await runtime.registry.add({
                mode: "managed",
                id: "winbox",
                name: "Win Box",
                host: "127.0.0.1",
                port: fixture.port,
                user: currentUser,
                identityFile: fixture.userKeyFile,
                enabled: true,
            });
            await runtime.registry.setPlatform("winbox", {
                platform: "win32",
                arch: "x64",
                home: "C:/Users/dev",
            });
            runtime.sync();
            const conns = runtime.connections()!;
            const scannedBox = await conns.scanHostKey("box");
            const scannedWin = await conns.scanHostKey("winbox");

            await conns.acceptHostKey("box", scannedBox.lines);
            await conns.acceptHostKey("winbox", scannedWin.lines);
            runtime.invalidateKnownHosts();
            runtime.sync();

            const sessionId = await newSession(app, repoDir);
            const winSessionId = await newSession(app, repoDir);
            const roSessionId = await newSession(app, repoDir);
            const peerSessionId = await newSession(app, repoDir);

            const setRemoteCwd = async (id: typeof sessionId, cwd: string) => {
                await app.harness.commit(async (tx) => {
                    (await tx.doc(SessionsDoc)).items[String(id)]!.cwd = cwd;
                    (await tx.doc(AgentDoc, id)).cwd = cwd;
                }, context);
            };

            await setRemoteCwd(sessionId, `ssh://box${repoDir}`);
            await setRemoteCwd(winSessionId, "ssh://winbox/C:/repo");
            await setRemoteCwd(roSessionId, `ro://box${repoDir}`);
            await setRemoteCwd(peerSessionId, `ssh://box${repoDir}`);

            // Mark `peerSessionId` as a peer-origin session.
            await app.harness.commit(async (tx) => {
                const doc = await tx.doc(SessionsDoc);

                doc.items[String(peerSessionId)] = {
                    ...doc.items[String(peerSessionId)]!,
                    peerOrigin: {
                        linkId: "link-1",
                        principalId: "peer-1",
                    },
                };
            }, context);

            const scoped = app.config.addUser("Scoped", "guest", [String(sessionId)]);

            // 1. View capabilities: owner gets `workspaceRead` (write: false) + `workspaceWrite`,
            //    `inRepository` stays false, and guest/viewer/scoped get null.
            const ownerTab = fakeTab(sessionId, me);
            const guestTab = fakeTab(sessionId, guest.user);
            const viewerTab = fakeTab(sessionId, viewer.user);
            const scopedTab = fakeTab(sessionId, scoped.user);

            await app.attach(ownerTab.client);
            await app.attach(guestTab.client);
            await app.attach(viewerTab.client);
            await app.attach(scopedTab.client);

            try {
                await until(
                    () =>
                        ownerTab.field("workspaceWrite") !== null &&
                        (ownerTab.field("branch") as { branch?: string } | null)?.branch === "main",
                    "owner receives workspaceWrite and real SSH branch main",
                    15_000,
                );
                assert.deepEqual(ownerTab.field("workspaceRead"), {
                    files: true,
                    changes: true,
                    branches: true,
                    write: false,
                });
                const ownerWrite = ownerTab.field("workspaceWrite") as {
                    revertChange: boolean;
                    switchLocalBranch: boolean;
                    generation: string;
                };

                assert.equal(ownerWrite.revertChange, true);
                assert.equal(ownerWrite.switchLocalBranch, true);
                assert.ok(ownerWrite.generation.length > 0);
                assert.equal(app.workspace.inRepository(`ssh://box${repoDir}`), false);
                assert.equal(guestTab.field("workspaceWrite"), null);
                assert.equal(viewerTab.field("workspaceWrite"), null);
                assert.equal(scopedTab.field("workspaceWrite"), null);

                // 2. Non-owner / peer / read-only provider / Windows denials BEFORE any write I/O.
                for (const token of [guest.token, viewer.token, scoped.token]) {
                    assert.equal(
                        (
                            await apiPost(token, `/api/c/${sessionId}/changes/revert/preflight`, {
                                path: "sub/hello.txt",
                            })
                        ).status,
                        403,
                    );
                    assert.equal(
                        (
                            await apiPost(token, `/api/c/${sessionId}/changes/revert`, {
                                path: "sub/hello.txt",
                                confirm: {},
                            })
                        ).status,
                        403,
                    );
                    assert.equal(
                        (
                            await apiPost(token, `/api/c/${sessionId}/branch/preflight`, {
                                name: "feature/beta",
                            })
                        ).status,
                        403,
                    );
                    assert.equal(
                        (
                            await apiPost(token, `/api/c/${sessionId}/branch`, {
                                name: "feature/beta",
                                confirm: {},
                            })
                        ).status,
                        403,
                    );
                }

                // Peer session refused (403).
                assert.equal(
                    (
                        await apiPost(
                            app.config.ownerToken,
                            `/api/c/${peerSessionId}/branch/preflight`,
                            { name: "feature/beta" },
                        )
                    ).status,
                    403,
                );
                // Windows remote refused (400).
                assert.equal(
                    (
                        await apiPost(
                            app.config.ownerToken,
                            `/api/c/${winSessionId}/branch/preflight`,
                            { name: "feature/beta" },
                        )
                    ).status,
                    400,
                );
                // Non-opted-in read-only provider refused (400).
                assert.equal(
                    (
                        await apiPost(
                            app.config.ownerToken,
                            `/api/c/${roSessionId}/changes/revert/preflight`,
                            { path: "sub/hello.txt" },
                        )
                    ).status,
                    400,
                );
                assert.equal(
                    (
                        await apiPost(
                            app.config.ownerToken,
                            `/api/c/${roSessionId}/branch/preflight`,
                            { name: "feature/beta" },
                        )
                    ).status,
                    400,
                );

                // 3. Forbidden operations still refused: create branch, track remote branch, missing confirm, download/reveal/file.
                assert.equal(
                    (
                        await apiPost(app.config.ownerToken, `/api/c/${sessionId}/branch`, {
                            name: "brand-new-branch",
                            create: true,
                        })
                    ).status,
                    400,
                );
                assert.equal(
                    (
                        await apiPost(app.config.ownerToken, `/api/c/${sessionId}/branch`, {
                            track: "origin/remote-only",
                        })
                    ).status,
                    400,
                );
                assert.equal(
                    (
                        await apiPost(app.config.ownerToken, `/api/c/${sessionId}/changes/revert`, {
                            path: "sub/hello.txt",
                        })
                    ).status,
                    400,
                );
                assert.equal(
                    (
                        await apiGet(
                            app.config.ownerToken,
                            `/api/c/${sessionId}/download?path=README.md`,
                        )
                    ).status,
                    400,
                );
                assert.equal(
                    (
                        await apiPost(app.config.ownerToken, `/api/c/${sessionId}/reveal`, {
                            path: "README.md",
                        })
                    ).status,
                    400,
                );

                // 4. Take Turns non-driver refusal (409).
                await app.harness.commit(async (tx) => {
                    const turns = await tx.doc(TurnsDoc, sessionId);

                    turns.on = true;
                    turns.driver = guest.user.id;
                }, context);
                assert.equal(
                    (
                        await apiPost(
                            app.config.ownerToken,
                            `/api/c/${sessionId}/changes/revert/preflight`,
                            { path: "sub/hello.txt" },
                        )
                    ).status,
                    409,
                );
                await app.harness.commit(async (tx) => {
                    const turns = await tx.doc(TurnsDoc, sessionId);

                    turns.on = false;
                    turns.driver = undefined;
                }, context);

                // 5. Machine-generation stale refusal behind SAME cwd and SAME providerToken!
                const preRes = await apiPost(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/changes/revert/preflight`,
                    { path: "sub/hello.txt" },
                );

                assert.equal(preRes.status, 200);
                const preBeforeTrustBump = (await preRes.json()) as {
                    supported: boolean;
                    pin: Record<string, unknown>;
                };

                assert.equal(preBeforeTrustBump.supported, true);
                // Rotate/re-accept host key -> bumps stateGeneration behind identical `ssh://box<repoDir>` and same provider registration!
                runtime.invalidateKnownHosts();
                const staleGenRes = await apiPost(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/changes/revert`,
                    { path: "sub/hello.txt", confirm: preBeforeTrustBump.pin },
                );

                assert.equal(staleGenRes.status, 409);
                assert.match(await staleGenRes.text(), /generation|trust|configuration/i);
                assert.equal(readFileSync(join(repoDir, "sub", "hello.txt"), "utf8"), "hello v2\n");

                // 6. Real SSH revert: tracked modified & tracked deleted restore cleanly;
                //    untracked, staged new, and partially staged new (`AM`) are refused with zero
                //    index or file effects even when presented with an old-style pin!
                const modPre = (await (
                    await apiPost(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/changes/revert/preflight`,
                        { path: "sub/hello.txt" },
                    )
                ).json()) as { supported: boolean; pin: Record<string, unknown> };

                assert.equal(modPre.supported, true);
                assert.equal(
                    (
                        await apiPost(app.config.ownerToken, `/api/c/${sessionId}/changes/revert`, {
                            path: "sub/hello.txt",
                            confirm: modPre.pin,
                        })
                    ).status,
                    200,
                );
                assert.equal(readFileSync(join(repoDir, "sub", "hello.txt"), "utf8"), "hello v1\n");

                // Deleted tracked file restored from HEAD.
                const delPre = (await (
                    await apiPost(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/changes/revert/preflight`,
                        { path: "gone.txt" },
                    )
                ).json()) as {
                    supported: boolean;
                    kind: string;
                    pin: Record<string, unknown>;
                };

                assert.equal(delPre.supported, true);
                assert.equal(delPre.kind, "deleted");
                assert.equal(
                    (
                        await apiPost(app.config.ownerToken, `/api/c/${sessionId}/changes/revert`, {
                            path: "gone.txt",
                            confirm: delPre.pin,
                        })
                    ).status,
                    200,
                );
                assert.equal(readFileSync(join(repoDir, "gone.txt"), "utf8"), "restore me\n");

                // Untracked, staged new, and partially staged new (`AM`) are refused in both
                // preflight and dispatch (including old-style and forged pins) with zero effects!
                const statusBeforeNewRefusals = git(repoDir, [
                    "status",
                    "--porcelain=v1",
                    "--untracked-files=all",
                ]);

                for (const [newPath, oldKind, oldStatus] of [
                    ["staged-new.txt", "added", "A "],
                    ["partial-staged-new.txt", "added", "AM"],
                    ["untracked-new.txt", "new", "??"],
                ] as const) {
                    const pre = (await (
                        await apiPost(
                            app.config.ownerToken,
                            `/api/c/${sessionId}/changes/revert/preflight`,
                            { path: newPath },
                        )
                    ).json()) as { supported: boolean; reason?: string; pin?: unknown };

                    assert.equal(pre.supported, false);
                    assert.equal(pre.pin, undefined);
                    assert.match(pre.reason ?? "", /not supported remotely/i);

                    // Old-style pin with `deleteUntracked: true` -> refused (409).
                    const oldPinRes = await apiPost(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/changes/revert`,
                        {
                            path: newPath,
                            confirm: {
                                ...modPre.pin,
                                path: newPath,
                                kind: oldKind,
                                statusCode: oldStatus,
                                headBlob: null,
                                deleteUntracked: true,
                            },
                        },
                    );

                    assert.equal(oldPinRes.status, 409);

                    // Forged tracked-looking pin pointing at the new file -> refused (409).
                    const forgedPinRes = await apiPost(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/changes/revert`,
                        {
                            path: newPath,
                            confirm: {
                                ...modPre.pin,
                                path: newPath,
                            },
                        },
                    );

                    assert.equal(forgedPinRes.status, 409);
                }

                assert.equal(
                    readFileSync(join(repoDir, "staged-new.txt"), "utf8"),
                    "staged new content\n",
                );
                assert.equal(
                    readFileSync(join(repoDir, "partial-staged-new.txt"), "utf8"),
                    "partial staged v2\n",
                );
                assert.equal(
                    readFileSync(join(repoDir, "untracked-new.txt"), "utf8"),
                    "untracked content\n",
                );
                assert.equal(
                    git(repoDir, ["status", "--porcelain=v1", "--untracked-files=all"]),
                    statusBeforeNewRefusals,
                    "refused new/staged/partially-staged adds over SSH must leave index and files untouched",
                );

                // Clean up new-file fixtures before branch switch and checkout-swap checks.
                git(repoDir, [
                    "rm",
                    "--cached",
                    "-q",
                    "-f",
                    "--",
                    "staged-new.txt",
                    "partial-staged-new.txt",
                ]);
                unlinkSync(join(repoDir, "staged-new.txt"));
                unlinkSync(join(repoDir, "partial-staged-new.txt"));
                unlinkSync(join(repoDir, "untracked-new.txt"));

                // 6b. Real SSH same-path identical-history checkout replacement is rejected (409)!
                writeFileSync(join(repoDir, "sub", "hello.txt"), "hello before swap\n");
                const swapCopyDir = join(outer, "repo-identical-copy");
                const parkedRepoDir = join(outer, "repo-parked");

                cpSync(repoDir, swapCopyDir, { recursive: true });
                const preRevertBeforeSwap = (await (
                    await apiPost(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/changes/revert/preflight`,
                        { path: "sub/hello.txt" },
                    )
                ).json()) as { supported: boolean; pin: Record<string, unknown> };
                const preBranchBeforeSwap = (await (
                    await apiPost(app.config.ownerToken, `/api/c/${sessionId}/branch/preflight`, {
                        name: "feature/beta",
                    })
                ).json()) as { supported: boolean; pin: Record<string, unknown> };

                assert.equal(preRevertBeforeSwap.supported, true);
                assert.equal(preBranchBeforeSwap.supported, true);

                // Swap a physically separate identical-history checkout into `repoDir`.
                renameSync(repoDir, parkedRepoDir);
                renameSync(swapCopyDir, repoDir);

                const swapRevertRes = await apiPost(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/changes/revert`,
                    { path: "sub/hello.txt", confirm: preRevertBeforeSwap.pin },
                );

                assert.equal(swapRevertRes.status, 409);
                assert.equal(
                    readFileSync(join(repoDir, "sub", "hello.txt"), "utf8"),
                    "hello before swap\n",
                );

                const swapBranchRes = await apiPost(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/branch`,
                    { name: "feature/beta", confirm: preBranchBeforeSwap.pin },
                );

                assert.equal(swapBranchRes.status, 409);
                assert.equal(git(repoDir, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");

                // Restore `sub/hello.txt` cleanly on the current checkout before the branch switch test.
                const freshHelloPre = (await (
                    await apiPost(
                        app.config.ownerToken,
                        `/api/c/${sessionId}/changes/revert/preflight`,
                        { path: "sub/hello.txt" },
                    )
                ).json()) as { supported: boolean; pin: Record<string, unknown> };

                assert.equal(freshHelloPre.supported, true);
                assert.equal(
                    (
                        await apiPost(app.config.ownerToken, `/api/c/${sessionId}/changes/revert`, {
                            path: "sub/hello.txt",
                            confirm: freshHelloPre.pin,
                        })
                    ).status,
                    200,
                );
                assert.equal(readFileSync(join(repoDir, "sub", "hello.txt"), "utf8"), "hello v1\n");

                // 7. Real SSH switch to existing local branch `feature/beta` updates HEAD, pushes view, clears caches, and audits!
                const brPre = (await (
                    await apiPost(app.config.ownerToken, `/api/c/${sessionId}/branch/preflight`, {
                        name: "feature/beta",
                    })
                ).json()) as {
                    supported: boolean;
                    targetCommit: string;
                    pin: Record<string, unknown>;
                };

                assert.equal(brPre.supported, true);
                assert.equal(brPre.targetCommit, betaSha);
                const swRes = await apiPost(app.config.ownerToken, `/api/c/${sessionId}/branch`, {
                    name: "feature/beta",
                    confirm: brPre.pin,
                });

                assert.equal(swRes.status, 200);
                assert.deepEqual(await swRes.json(), { branch: "feature/beta" });
                assert.equal(
                    git(repoDir, ["symbolic-ref", "--short", "HEAD"]).trim(),
                    "feature/beta",
                );
                assert.equal(readFileSync(join(repoDir, "README.md"), "utf8"), "ssh readme beta\n");

                await until(
                    () =>
                        (ownerTab.field("branch") as { branch?: string } | null)?.branch ===
                        "feature/beta",
                    "owner tab view updates to feature/beta after remote branch switch",
                    10_000,
                );
                assert.equal(guestTab.field("branch"), null);

                // Verify conflicting switch back to `main` is refused cleanly without --force.
                writeFileSync(join(repoDir, "README.md"), "unsaved edit on beta\n");
                const backPre = (await (
                    await apiPost(app.config.ownerToken, `/api/c/${sessionId}/branch/preflight`, {
                        name: "main",
                    })
                ).json()) as { supported: boolean; pin: Record<string, unknown> };

                assert.equal(backPre.supported, true);
                const conflictRes = await apiPost(
                    app.config.ownerToken,
                    `/api/c/${sessionId}/branch`,
                    { name: "main", confirm: backPre.pin },
                );

                assert.equal(conflictRes.status, 409);
                assert.match(await conflictRes.text(), /would be overwritten/i);
                assert.equal(
                    git(repoDir, ["symbolic-ref", "--short", "HEAD"]).trim(),
                    "feature/beta",
                );

                // Verify audit log recorded remote write mutations cleanly.
                await runtime.audit.drain();
                const auditEntries = await runtime.audit.read({ machine: "box", limit: 100 });

                assert.ok(
                    auditEntries.some((entry) => entry.subject?.includes("git-revert:")),
                    "audit log records remote git revert",
                );
                assert.ok(
                    auditEntries.some((entry) => entry.subject?.includes("git-switch-branch:")),
                    "audit log records remote git branch switch",
                );
            } finally {
                app.detach(ownerTab.client);
                app.detach(guestTab.client);
                app.detach(viewerTab.client);
                app.detach(scopedTab.client);
            }

            // 8. Simultaneous incompatible operations guard (using a latched write provider).
            const writeLatch = makeLatch();
            const baseAccess = new EnvWorkspaceAccess({
                env: new NodeExecutionEnv({ cwd: repoDir }),
                rootPath: repoDir,
                platform: hostPlatform,
                allowWrites: { revertChange: true, switchLocalBranch: true },
            });
            const latchedAccess: WorkspaceAccess = {
                writeCapabilities: { revertChange: true, switchLocalBranch: true },
                listDir: (...args) => baseAccess.listDir(...args),
                listFiles: (...args) => baseAccess.listFiles(...args),
                viewFile: (...args) => baseAccess.viewFile(...args),
                readFile: (...args) => baseAccess.readFile(...args),
                gitHead: (...args) => baseAccess.gitHead(...args),
                gitChanges: (...args) => baseAccess.gitChanges(...args),
                gitDiff: (...args) => baseAccess.gitDiff(...args),
                gitBranches: (...args) => baseAccess.gitBranches(...args),
                gitRevertPreflight: (...args) => baseAccess.gitRevertPreflight(...args),
                gitRevertChange: async (req, opts) => {
                    writeLatch.enter();
                    await writeLatch.wait();

                    return baseAccess.gitRevertChange(req, opts);
                },
                gitSwitchBranchPreflight: (...args) => baseAccess.gitSwitchBranchPreflight(...args),
                gitSwitchLocalBranch: (...args) => baseAccess.gitSwitchLocalBranch(...args),
            };
            const removeLatched = app.registerWorkspaceProvider("latched", {
                isolated: true,
                env: () => new NodeExecutionEnv({ cwd: repoDir }),
                resolveCwd: async (cwd) => cwd,
                describe: () => ({ platform: hostPlatform, displayPath: repoDir }),
                workspaceWriteCapabilities: () => ({
                    revertChange: true,
                    switchLocalBranch: true,
                }),
                workspaceGeneration: () => "latched:gen1",
                workspaceAccess: () => latchedAccess,
            });

            try {
                const setCwd = async (id: typeof sessionId, cwd: string) => {
                    await app.harness.commit(async (tx) => {
                        (await tx.doc(SessionsDoc)).items[String(id)]!.cwd = cwd;
                        (await tx.doc(AgentDoc, id)).cwd = cwd;
                    }, context);
                };

                const latchedSession = await newSession(app, repoDir);

                await setCwd(latchedSession, `latched://box${repoDir}`);
                const pre = (await (
                    await apiPost(
                        app.config.ownerToken,
                        `/api/c/${latchedSession}/changes/revert/preflight`,
                        { path: "README.md" },
                    )
                ).json()) as { supported: boolean; pin: Record<string, unknown> };

                assert.equal(pre.supported, true);

                const firstWrite = apiPost(
                    app.config.ownerToken,
                    `/api/c/${latchedSession}/changes/revert`,
                    { path: "README.md", confirm: pre.pin },
                );

                try {
                    await writeLatch.entered;

                    // Concurrent revert, branch switch, submit, and `!` shell are all rejected with 409!
                    const concRevert = await apiPost(
                        app.config.ownerToken,
                        `/api/c/${latchedSession}/changes/revert`,
                        { path: "README.md", confirm: pre.pin },
                    );

                    assert.equal(concRevert.status, 409, `concRevert: ${await concRevert.text()}`);

                    const concSubmit = await apiPost(
                        app.config.ownerToken,
                        `/api/c/${latchedSession}/submit`,
                        { text: "hello while reverting", requestId: "req-concurrent-1" },
                    );

                    assert.equal(concSubmit.status, 409, `concSubmit: ${await concSubmit.text()}`);

                    const concShell = await apiPost(
                        app.config.ownerToken,
                        `/api/c/${latchedSession}/shell`,
                        { command: "echo concurrent" },
                    );

                    assert.equal(concShell.status, 409, `concShell: ${await concShell.text()}`);

                    const concConfigure = await apiPost(
                        app.config.ownerToken,
                        `/api/c/${latchedSession}/configure`,
                        { cwd: `latched://box${repoDir}` },
                    );

                    assert.equal(
                        concConfigure.status,
                        409,
                        `concConfigure: ${await concConfigure.text()}`,
                    );
                } finally {
                    writeLatch.release();
                    await firstWrite.catch(() => {});
                }

                assert.equal((await firstWrite).status, 200);
            } finally {
                removeLatched();
            }

            // 9. Session moved (`cwd` changed) refuses stale confirm with 409.
            const movedSession = await newSession(app, repoDir);

            await setRemoteCwd(movedSession, `ssh://box${repoDir}`);

            writeFileSync(join(repoDir, "README.md"), "edit before move\n");
            const preBeforeMove = (await (
                await apiPost(
                    app.config.ownerToken,
                    `/api/c/${movedSession}/changes/revert/preflight`,
                    { path: "README.md" },
                )
            ).json()) as { supported: boolean; pin: Record<string, unknown> };

            assert.equal(preBeforeMove.supported, true);
            const movedDir = join(outer, "other-dir");

            mkdirSync(movedDir, { recursive: true });
            await setRemoteCwd(movedSession, `ssh://box${movedDir}`);

            const staleCwdRes = await apiPost(
                app.config.ownerToken,
                `/api/c/${movedSession}/changes/revert`,
                { path: "README.md", confirm: preBeforeMove.pin },
            );

            assert.equal(staleCwdRes.status, 409);
        } finally {
            removeRo();
            removeSsh();
            runtime.close();
            await http.close();
            await app.close();
        }
    },
);

test("shared remote folder idle guard: sibling Pi/shell work blocks remote revert & branch switch (pre-dispatch, locked recheck, and normalized aliases) while preserving unrelated folders and machines", async () => {
    const outer = makeTempDir("shared-idle");
    const repoDir = join(outer, "repo");
    const otherDir = join(outer, "other");

    mkdirSync(repoDir, { recursive: true });
    mkdirSync(otherDir, { recursive: true });

    gitInit(repoDir, "main");
    writeFileSync(join(repoDir, "app.txt"), "v1\n");
    gitCommitAll(repoDir, "initial");
    git(repoDir, ["checkout", "-q", "-b", "feature/other"]);
    writeFileSync(join(repoDir, "branch-only.txt"), "feature\n");
    gitCommitAll(repoDir, "feature commit");
    git(repoDir, ["checkout", "-q", "main"]);
    writeFileSync(join(repoDir, "app.txt"), "v2\n");

    const latchesToRelease: { release(): void }[] = [];

    const trackedLatch = () => {
        const latch = makeLatch();

        latchesToRelease.push(latch);

        return latch;
    };

    const waitLatchOrAbort = (
        latch: ReturnType<typeof makeLatch>,
        signal?: AbortSignal,
    ): Promise<void> => {
        if (signal?.aborted) {
            return Promise.resolve();
        }

        return new Promise<void>((resolve) => {
            const done = () => resolve();

            signal?.addEventListener("abort", done, { once: true });
            void latch.wait().then(() => {
                signal?.removeEventListener("abort", done);
                resolve();
            });
        });
    };

    let activePiLatch: ReturnType<typeof makeLatch> | undefined;
    const faux = scriptedModel(async (reqCtx, options) => {
        const { text } = lastText(reqCtx as never);

        if (text.includes("hold-pi") && activePiLatch !== undefined) {
            const latch = activePiLatch;

            latch.enter();
            await waitLatchOrAbort(
                latch,
                (options as { signal?: AbortSignal } | undefined)?.signal,
            );
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });

    const app = await openApp(faux, join(helpersRoot, "data-rww-shared-idle"));
    const me = owner(app);

    let activeShellLatch: ReturnType<typeof makeLatch> | undefined;
    let beforeDispatchHook: (() => Promise<void>) | undefined;

    const makeStubEnv = (rootDir: string): ExecutionEnv => {
        const base = new NodeExecutionEnv({ cwd: rootDir });

        return new Proxy(base, {
            get(target, prop) {
                if (prop === "exec") {
                    return async (
                        command: string | readonly string[],
                        options: Parameters<ExecutionEnv["exec"]>[1],
                        ctx: Parameters<ExecutionEnv["exec"]>[2],
                    ) => {
                        if (
                            typeof command === "string" &&
                            command.includes("hold-shell") &&
                            activeShellLatch !== undefined
                        ) {
                            const latch = activeShellLatch;

                            latch.enter();
                            await waitLatchOrAbort(latch, ctx?.abortSignal);

                            if (ctx?.abortSignal?.aborted) {
                                return err(new ExecutionError("aborted", "aborted"));
                            }

                            return ok({ exitCode: 0 });
                        }

                        return target.exec(command, options, ctx);
                    };
                }

                const value = Reflect.get(target, prop, target) as unknown;

                return typeof value === "function"
                    ? (value as (...args: unknown[]) => unknown).bind(target)
                    : value;
            },
        });
    };

    const repoAccess = new EnvWorkspaceAccess({
        env: new NodeExecutionEnv({ cwd: repoDir }),
        rootPath: repoDir,
        platform: hostPlatform,
        allowWrites: { revertChange: true, switchLocalBranch: true },
    });

    const stubAccess: WorkspaceAccess = {
        writeCapabilities: { revertChange: true, switchLocalBranch: true },
        listDir: (...args) => repoAccess.listDir(...args),
        listFiles: (...args) => repoAccess.listFiles(...args),
        viewFile: (...args) => repoAccess.viewFile(...args),
        readFile: (...args) => repoAccess.readFile(...args),
        gitHead: (...args) => repoAccess.gitHead(...args),
        gitChanges: (...args) => repoAccess.gitChanges(...args),
        gitDiff: (...args) => repoAccess.gitDiff(...args),
        gitBranches: (...args) => repoAccess.gitBranches(...args),
        gitRevertPreflight: (...args) => repoAccess.gitRevertPreflight(...args),
        gitRevertChange: async (req, opts) => {
            if (beforeDispatchHook !== undefined) {
                const hook = beforeDispatchHook;

                beforeDispatchHook = undefined;
                await hook();
            }

            return repoAccess.gitRevertChange(req, opts);
        },
        gitSwitchBranchPreflight: (...args) => repoAccess.gitSwitchBranchPreflight(...args),
        gitSwitchLocalBranch: async (req, opts) => {
            if (beforeDispatchHook !== undefined) {
                const hook = beforeDispatchHook;

                beforeDispatchHook = undefined;
                await hook();
            }

            return repoAccess.gitSwitchLocalBranch(req, opts);
        },
    };

    const removeStub = app.registerWorkspaceProvider("stub", {
        isolated: true,
        env: (cwd) => makeStubEnv(cwd.includes(otherDir) ? otherDir : repoDir),
        resolveCwd: async (cwd) => cwd,
        describe: (cwd) => ({
            platform: hostPlatform,
            displayPath: cwd.includes(otherDir) ? otherDir : repoDir,
        }),
        workspaceWriteCapabilities: () => ({ revertChange: true, switchLocalBranch: true }),
        workspaceGeneration: () => "stub:gen1",
        workspaceAccess: () => stubAccess,
    });

    const setCwd = async (id: Awaited<ReturnType<typeof newSession>>, cwd: string) => {
        await app.harness.commit(async (tx) => {
            (await tx.doc(SessionsDoc)).items[String(id)]!.cwd = cwd;
            (await tx.doc(AgentDoc, id)).cwd = cwd;
        }, context);
    };

    try {
        const sTarget = await newSession(app, repoDir);
        const sSibling = await newSession(app, repoDir);
        const sAliasTrailing = await newSession(app, repoDir);
        const sAliasDot = await newSession(app, repoDir);
        const sOtherFolder = await newSession(app, otherDir);
        const sOtherMachine = await newSession(app, repoDir);
        const sLocal = await newSession(app, repoDir);

        await setCwd(sTarget, `stub://box${repoDir}`);
        await setCwd(sSibling, `stub://box${repoDir}`);
        await setCwd(sAliasTrailing, `stub://box${repoDir}/`);
        await setCwd(sAliasDot, `stub://box${repoDir}/.`);
        await setCwd(sOtherFolder, `stub://box${otherDir}`);
        await setCwd(sOtherMachine, `stub://box2${repoDir}`);

        const revertPre = await app.workspace.preflightRemoteRevert(sTarget, me, "app.txt");
        const switchPre = await app.workspace.preflightRemoteSwitchBranch(
            sTarget,
            me,
            "feature/other",
        );

        assert.equal(revertPre.supported, true);
        assert.ok(revertPre.pin);
        assert.equal(switchPre.supported, true);
        assert.ok(switchPre.pin);

        // 1. Sibling session with active Pi work blocks revert & switch pre-dispatch.
        const piLatch1 = trackedLatch();

        activePiLatch = piLatch1;

        try {
            await app.commands.submit(sSibling, me, {
                text: "hold-pi sibling-1",
                requestId: "req-pi-sib-1",
            });
            await until(() => app.isBusy(sSibling), "sibling Pi run active");

            await assert.rejects(
                () => app.workspace.preflightRemoteRevert(sTarget, me, "app.txt"),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /another session/i.test(error.message),
            );
            await assert.rejects(
                () => app.workspace.revertChange(sTarget, me, "app.txt", revertPre.pin),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /another session/i.test(error.message),
            );
            await assert.rejects(
                () => app.workspace.preflightRemoteSwitchBranch(sTarget, me, "feature/other"),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /another session/i.test(error.message),
            );
            await assert.rejects(
                () =>
                    app.workspace.switchBranch(sTarget, me, {
                        name: "feature/other",
                        confirm: switchPre.pin,
                    }),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /another session/i.test(error.message),
            );

            assert.equal(readFileSync(join(repoDir, "app.txt"), "utf8"), "v2\n");
            assert.equal(git(repoDir, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
        } finally {
            piLatch1.release();
            await until(() => !app.isBusy(sSibling), "sibling Pi run finished");
        }

        // 2. Sibling session with active `!` shell work blocks revert & switch pre-dispatch.
        const shellLatch1 = trackedLatch();

        activeShellLatch = shellLatch1;

        try {
            await app.shell.start(sSibling, me, {
                command: "hold-shell sibling-1",
                context: false,
                requestId: "req-sh-sib-1",
            });
            await until(() => app.shell.hasRunning(sSibling), "sibling shell active");

            await assert.rejects(
                () => app.workspace.preflightRemoteRevert(sTarget, me, "app.txt"),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /shell command.*another session/i.test(error.message),
            );
            await assert.rejects(
                () => app.workspace.revertChange(sTarget, me, "app.txt", revertPre.pin),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /shell command.*another session/i.test(error.message),
            );
            await assert.rejects(
                () => app.workspace.preflightRemoteSwitchBranch(sTarget, me, "feature/other"),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /shell command.*another session/i.test(error.message),
            );
            await assert.rejects(
                () =>
                    app.workspace.switchBranch(sTarget, me, {
                        name: "feature/other",
                        confirm: switchPre.pin,
                    }),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /shell command.*another session/i.test(error.message),
            );

            assert.equal(readFileSync(join(repoDir, "app.txt"), "utf8"), "v2\n");
            assert.equal(git(repoDir, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
        } finally {
            shellLatch1.release();
            await until(() => !app.shell.hasRunning(sSibling), "sibling shell finished");
        }

        // 3. Normalized folder aliases (trailing slash `/` and `/.`) block revert & switch.
        const piLatchAlias = trackedLatch();

        activePiLatch = piLatchAlias;

        try {
            await app.commands.submit(sAliasTrailing, me, {
                text: "hold-pi alias-trailing",
                requestId: "req-pi-alias-1",
            });
            await until(() => app.isBusy(sAliasTrailing), "trailing-slash alias Pi run active");

            await assert.rejects(
                () => app.workspace.revertChange(sTarget, me, "app.txt", revertPre.pin),
                (error: unknown) => error instanceof HttpError && error.status === 409,
            );
            await assert.rejects(
                () =>
                    app.workspace.switchBranch(sTarget, me, {
                        name: "feature/other",
                        confirm: switchPre.pin,
                    }),
                (error: unknown) => error instanceof HttpError && error.status === 409,
            );
        } finally {
            piLatchAlias.release();
            await until(() => !app.isBusy(sAliasTrailing), "trailing-slash alias Pi run finished");
        }

        const shellLatchAlias = trackedLatch();

        activeShellLatch = shellLatchAlias;

        try {
            await app.shell.start(sAliasDot, me, {
                command: "hold-shell alias-dot",
                context: false,
                requestId: "req-sh-alias-1",
            });
            await until(() => app.shell.hasRunning(sAliasDot), "dot alias shell active");

            await assert.rejects(
                () => app.workspace.revertChange(sTarget, me, "app.txt", revertPre.pin),
                (error: unknown) => error instanceof HttpError && error.status === 409,
            );
            await assert.rejects(
                () =>
                    app.workspace.switchBranch(sTarget, me, {
                        name: "feature/other",
                        confirm: switchPre.pin,
                    }),
                (error: unknown) => error instanceof HttpError && error.status === 409,
            );
        } finally {
            shellLatchAlias.release();
            await until(() => !app.shell.hasRunning(sAliasDot), "dot alias shell finished");
        }

        // 4. Final locked recheck (`beforeDispatch`): sibling Pi becomes active AFTER lock acquisition.
        const piLatchLockedRevert = trackedLatch();

        activePiLatch = piLatchLockedRevert;

        try {
            beforeDispatchHook = async () => {
                // Mutation lock must also cover normalized aliases while held.
                assert.equal(app.workspace.hasRemoteMutationInFlight(sTarget), true);
                assert.equal(app.workspace.hasRemoteMutationInFlight(sAliasTrailing), true);

                // Simulate a sibling turn admitted right before the lock that becomes active before dispatch.
                const siblingConv = await app.conversation(sSibling);

                await siblingConv.submit(
                    {
                        type: "input",
                        content: "hold-pi locked-revert",
                        whenBusy: "followUp",
                        requestId: "req-locked-revert-sib",
                    },
                    context,
                );
                await until(() => app.isBusy(sSibling), "sibling Pi active before revert dispatch");
            };

            await assert.rejects(
                () => app.workspace.revertChange(sTarget, me, "app.txt", revertPre.pin),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /another session/i.test(error.message),
            );
            assert.equal(app.workspace.hasRemoteMutationInFlight(sTarget), false);
            assert.equal(readFileSync(join(repoDir, "app.txt"), "utf8"), "v2\n");
        } finally {
            piLatchLockedRevert.release();
            await until(() => !app.isBusy(sSibling), "sibling Pi finished after locked revert");
        }

        const piLatchLockedSwitch = trackedLatch();

        activePiLatch = piLatchLockedSwitch;

        try {
            beforeDispatchHook = async () => {
                const siblingConv = await app.conversation(sSibling);

                await siblingConv.submit(
                    {
                        type: "input",
                        content: "hold-pi locked-switch",
                        whenBusy: "followUp",
                        requestId: "req-locked-switch-sib",
                    },
                    context,
                );
                await until(() => app.isBusy(sSibling), "sibling Pi active before switch dispatch");
            };

            await assert.rejects(
                () =>
                    app.workspace.switchBranch(sTarget, me, {
                        name: "feature/other",
                        confirm: switchPre.pin,
                    }),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /another session/i.test(error.message),
            );
            assert.equal(app.workspace.hasRemoteMutationInFlight(sTarget), false);
            assert.equal(git(repoDir, ["symbolic-ref", "--short", "HEAD"]).trim(), "main");
        } finally {
            piLatchLockedSwitch.release();
            await until(() => !app.isBusy(sSibling), "sibling Pi finished after locked switch");
        }

        // 5. Unrelated folder on the SAME remote machine does NOT block remote revert.
        const piLatchOtherFolder = trackedLatch();
        const shellLatchOtherFolder = trackedLatch();

        activePiLatch = piLatchOtherFolder;
        activeShellLatch = shellLatchOtherFolder;

        try {
            await app.commands.submit(sOtherFolder, me, {
                text: "hold-pi other-folder",
                requestId: "req-pi-other-folder",
            });
            await app.shell.start(sOtherFolder, me, {
                command: "hold-shell other-folder",
                context: false,
                requestId: "req-sh-other-folder",
            });
            await until(
                () => app.isBusy(sOtherFolder) && app.shell.hasRunning(sOtherFolder),
                "other-folder Pi and shell active",
            );

            await app.workspace.revertChange(sTarget, me, "app.txt", revertPre.pin);
            assert.equal(readFileSync(join(repoDir, "app.txt"), "utf8"), "v1\n");
        } finally {
            piLatchOtherFolder.release();
            shellLatchOtherFolder.release();
            await until(
                () => !app.isBusy(sOtherFolder) && !app.shell.hasRunning(sOtherFolder),
                "other-folder work finished",
            );
        }

        // 6. Same path on a DIFFERENT remote machine (and local session) does NOT block branch switch.
        const piLatchOtherMachine = trackedLatch();
        const shellLatchOtherMachine = trackedLatch();

        activePiLatch = piLatchOtherMachine;
        activeShellLatch = shellLatchOtherMachine;

        try {
            await app.commands.submit(sOtherMachine, me, {
                text: "hold-pi other-machine",
                requestId: "req-pi-other-machine",
            });
            await app.commands.submit(sLocal, me, {
                text: "hold-pi local-same-path",
                requestId: "req-pi-local-same",
            });
            await app.shell.start(sOtherMachine, me, {
                command: "hold-shell other-machine",
                context: false,
                requestId: "req-sh-other-machine",
            });
            await until(
                () =>
                    app.isBusy(sOtherMachine) &&
                    app.isBusy(sLocal) &&
                    app.shell.hasRunning(sOtherMachine),
                "other-machine and local work active",
            );

            const switched = await app.workspace.switchBranch(sTarget, me, {
                name: "feature/other",
                confirm: switchPre.pin,
            });

            assert.equal(switched.branch, "feature/other");
            assert.equal(git(repoDir, ["symbolic-ref", "--short", "HEAD"]).trim(), "feature/other");
        } finally {
            piLatchOtherMachine.release();
            shellLatchOtherMachine.release();
            await until(
                () =>
                    !app.isBusy(sOtherMachine) &&
                    !app.isBusy(sLocal) &&
                    !app.shell.hasRunning(sOtherMachine),
                "other-machine and local work finished",
            );
        }
    } finally {
        for (const latch of latchesToRelease) {
            latch.release();
        }

        removeStub();
        await app.close();
    }
});
