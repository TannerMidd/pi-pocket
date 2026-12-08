// Deterministic concurrency race tests between M5 remote workspace mutations (Git revert/restore,
// Git branch switch, remote file upload) and M6 SSH human terminal admission/lifecycle.
import {
    cleanUp,
    newSession,
    openApp,
    owner,
    root as helpersRoot,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { type ExecutionEnv, FileError, err } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { HttpError } from "../src/server/errors.ts";
import {
    hostKeyAlias,
    type RemoteTerminalHandle,
} from "../src/server/extensions/remote-machines/connections.ts";
import {
    createRemoteMachinesRuntime,
    type RemoteMachinesRuntime,
} from "../src/server/extensions/remote-machines/runtime.ts";
import { RemoteTerminalManager } from "../src/server/extensions/remote-machines/terminal.ts";
import {
    registerTerminalRoutes,
    type TerminalOpenResult,
} from "../src/server/extensions/remote-machines/terminal-route.ts";
import type { ExtensionWeb, WebHandler } from "../src/server/host.ts";
import { WorkspaceAccessError, noClobberLinkArgv } from "../src/server/workspace-access.ts";

const DUMMY_PUBKEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyDataForWorkspaceRaceTest";
const HOST_PLATFORM: "linux" | "darwin" | "android" =
    process.platform === "darwin" ? "darwin" : process.platform === "android" ? "android" : "linux";

interface Latch {
    readonly entered: Promise<void>;
    enter(): void;
    wait(): Promise<void>;
    release(): void;
}

function makeLatch(): Latch {
    let markEntered!: () => void;
    let releaseWait!: () => void;
    let released = false;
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
        release: () => {
            if (!released) {
                released = true;
                releaseWait();
            }
        },
    };
}

function awaitLatchOrFailure(latch: Latch, op: Promise<unknown>, label: string): Promise<void> {
    return Promise.race([
        latch.entered,
        op.then(
            () => {
                throw new Error(`Operation completed before hitting latch: ${label}`);
            },
            (error: unknown) => {
                throw error;
            },
        ),
    ]);
}

function makeAbortError(message = "Aborted"): Error {
    const error = new Error(message);

    error.name = "AbortError";

    return error;
}

function statusOf(error: unknown): number | undefined {
    return typeof error === "object" && error !== null && "status" in error
        ? Number((error as { status: unknown }).status)
        : undefined;
}

function git(cwd: string, args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function createGitRepo(dir: string): string {
    mkdirSync(dir, { recursive: true });
    const repo = realpathSync(dir);

    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "user.name", "Race Tester"]);
    git(repo, ["config", "user.email", "race@example.invalid"]);
    writeFileSync(join(repo, "note.txt"), "initial line\n", "utf8");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "initial"]);
    git(repo, ["branch", "feature"]);

    return repo;
}

function createFakeSsh(dir: string): string {
    const file = join(dir, "ssh-stub");

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        file,
        `#!${process.execPath}\nprocess.stderr.write("OpenSSH_9.6p1, OpenSSL 3.0\\n");\nprocess.exit(0);\n`,
        { mode: 0o755 },
    );
    chmodSync(file, 0o755);

    return file;
}

interface ControlledTerminal {
    readonly machineId: string;
    readonly closedCount: () => number;
    triggerExit(code?: number): void;
}

interface EnvHooks {
    exec?: (machineId: string, argv: readonly string[]) => Promise<void> | void;
    writeFile?: (machineId: string, path: string) => Promise<void> | void;
    failWriteFile?: (machineId: string, path: string) => string | undefined;
}

interface TerminalHooks {
    onOpen?: (
        machineId: string,
        signal?: AbortSignal,
    ) => Promise<{ readonly failWith?: Error } | void> | { readonly failWith?: Error } | void;
}

async function createRaceFixture(name: string) {
    const base = join(helpersRoot, `race-${name}`);
    const dataDir = join(base, "data");
    const repoA = createGitRepo(join(base, "repo-a"));
    const repoB = createGitRepo(join(base, "repo-b"));
    const sshStub = createFakeSsh(join(base, "bin"));

    mkdirSync(dataDir, { recursive: true });

    const envHooks: EnvHooks = {};
    const terminalHooks: TerminalHooks = {};
    const execCalls: { readonly machineId: string; readonly argv: readonly string[] }[] = [];
    const writeFileCalls: { readonly machineId: string; readonly path: string }[] = [];
    const openTerminalCalls: string[] = [];
    const controlledTerminals: ControlledTerminal[] = [];

    const wrapEnv = (machineId: string, cwd: string): ExecutionEnv => {
        const inner = new NodeExecutionEnv({ cwd });

        return new Proxy(inner, {
            get(target, prop, receiver) {
                if (prop === "exec") {
                    return async (
                        command: string | readonly string[],
                        options?: unknown,
                        ctx?: unknown,
                    ) => {
                        const argv = Array.isArray(command) ? [...command] : [String(command)];

                        execCalls.push({ machineId, argv });
                        await envHooks.exec?.(machineId, argv);

                        return await (
                            target.exec as (
                                cmd: string | readonly string[],
                                opts?: unknown,
                                c?: unknown,
                            ) => ReturnType<ExecutionEnv["exec"]>
                        )(command, options, ctx);
                    };
                }

                if (prop === "writeFile") {
                    return async (path: string, data: Uint8Array | string, ctx?: unknown) => {
                        writeFileCalls.push({ machineId, path });
                        await envHooks.writeFile?.(machineId, path);

                        const failMsg = envHooks.failWriteFile?.(machineId, path);

                        if (failMsg !== undefined) {
                            return err(new FileError("unknown", failMsg, path));
                        }

                        return await (
                            target.writeFile as (
                                p: string,
                                d: Uint8Array | string,
                                c?: unknown,
                            ) => ReturnType<ExecutionEnv["writeFile"]>
                        )(path, data, ctx);
                    };
                }

                const value = Reflect.get(target, prop, receiver);

                return typeof value === "function" ? value.bind(target) : value;
            },
        });
    };

    const app = await openApp(scriptedModel(), dataDir);
    const ownerUser = owner(app);

    let runtime!: RemoteMachinesRuntime;

    runtime = createRemoteMachinesRuntime(
        {
            dataDir,
            roleOf: (id) => app.config.userById(id)?.role,
            cwdOf: (cid) => app.cwdOf(cid),
        },
        {
            ssh: sshStub,
            envOverride: (machineId, remotePath) => wrapEnv(machineId, remotePath),
            connectionDeps: {
                openTerminal: async (machineId, opts) => {
                    openTerminalCalls.push(machineId);

                    const hookRes = await terminalHooks.onOpen?.(machineId, opts.signal);

                    if (opts.signal?.aborted) {
                        throw makeAbortError("Terminal open aborted");
                    }

                    if (hookRes?.failWith !== undefined) {
                        throw hookRes.failWith;
                    }

                    let resolveExit!: (code: number) => void;
                    let exitedDone = false;
                    let closed = 0;
                    const exited = new Promise<number>((resolve) => {
                        resolveExit = resolve;
                    });

                    const finishExit = (code = 0): void => {
                        if (!exitedDone) {
                            exitedDone = true;
                            resolveExit(code);
                        }
                    };

                    controlledTerminals.push({
                        machineId,
                        closedCount: () => closed,
                        triggerExit: finishExit,
                    });

                    const handle: RemoteTerminalHandle = {
                        pid: 10_000 + openTerminalCalls.length,
                        exited,
                        write() {},
                        resize() {},
                        close() {
                            closed += 1;
                            finishExit(0);
                        },
                    };

                    return handle;
                },
            },
        },
    );

    const terminalManager = new RemoteTerminalManager(runtime, {
        maxPerMachine: 1,
        maxTotal: 4,
        onActiveChanged: (machineId) => {
            runtime.notifyTerminalStateChanged(machineId);
        },
    });

    runtime.setTerminalActiveCheck((machineId) => terminalManager.hasActiveMachine(machineId));

    const routes = new Map<string, WebHandler>();
    const web = {
        api: 2,
        module: "remote-machines",
        route(method: string, path: string, handle: WebHandler) {
            routes.set(`${method} ${path}`, handle);
        },
        client() {},
        send() {},
        error(status: number, message: string) {
            return new HttpError(status, message);
        },
        onDispose() {},
    } as unknown as ExtensionWeb;

    const disposeRoutes = registerTerminalRoutes(web, runtime, terminalManager);

    for (const [id, label, home] of [
        ["machine-a", "Machine A", repoA],
        ["machine-b", "Machine B", repoB],
    ] as const) {
        await runtime.registry.add({
            id,
            name: label,
            mode: "managed",
            host: "127.0.0.1",
        });
        await runtime.registry.setPlatform(id, {
            platform: HOST_PLATFORM,
            arch: "x64",
            home,
        });
    }

    const remoteDir = join(dataDir, "x.pocket-remote");

    mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
    writeFileSync(
        join(remoteDir, "known_hosts"),
        `${hostKeyAlias("machine-a")} ${DUMMY_PUBKEY}\n${hostKeyAlias("machine-b")} ${DUMMY_PUBKEY}\n`,
        { mode: 0o600 },
    );
    chmodSync(join(remoteDir, "known_hosts"), 0o600);
    runtime.invalidateKnownHosts();
    runtime.sync();

    const unregisterProvider = app.registerWorkspaceProvider("ssh", runtime.provider);

    const cwdA = `ssh://machine-a${repoA}`;
    const cwdB = `ssh://machine-b${repoB}`;
    const sessionA = await newSession(app, cwdA);
    const sessionB = await newSession(app, cwdB);

    const callTerminalRoute = async <T = unknown>(
        action: "open" | "read" | "input" | "resize" | "close",
        machineId: string,
        body: Record<string, unknown>,
        signal?: AbortSignal,
    ): Promise<T> => {
        const handler = routes.get(`POST machines/:id/terminal/${action}`);

        assert.ok(handler !== undefined, `missing terminal route ${action}`);

        return (await handler({
            method: "POST",
            params: { id: machineId },
            query: new URLSearchParams(),
            body,
            user: ownerUser,
            signal: signal ?? new AbortController().signal,
            sessions: () => [],
            snapshot: async () => undefined,
            context: {} as never,
            commit: async <R>(fn: (tx: never) => R | Promise<R>) => fn({} as never),
            createSession: async () => ({ id: 1 }),
        } as unknown as Parameters<WebHandler>[0])) as T;
    };

    const dispose = async (): Promise<void> => {
        disposeRoutes();
        terminalManager.terminateAll("test teardown");
        unregisterProvider();
        runtime.close(false);
        await app.close();
    };

    return {
        app,
        ownerUser,
        runtime,
        terminalManager,
        repoA,
        repoB,
        cwdA,
        cwdB,
        sessionA,
        sessionB,
        envHooks,
        terminalHooks,
        execCalls,
        writeFileCalls,
        openTerminalCalls,
        controlledTerminals,
        callTerminalRoute,
        dispose,
    };
}

function countGitSubcommand(
    calls: readonly { readonly machineId: string; readonly argv: readonly string[] }[],
    machineId: string,
    subcommand: string,
): number {
    return calls.filter(
        (call) =>
            call.machineId === machineId &&
            call.argv[0] === "git" &&
            call.argv.includes(subcommand),
    ).length;
}

function isUploadPublishArgv(
    argv: readonly string[],
    platform: "linux" | "darwin" | "android",
): boolean {
    const expected = noClobberLinkArgv(platform, "/src", "/dst");

    if (expected === undefined) {
        return false;
    }

    const prefix = expected.slice(0, -2);

    return argv.length === expected.length && prefix.every((token, index) => argv[index] === token);
}

after(() => {
    cleanUp();
});

test(
    "(a) overlapping Git revert/restore and terminal open: both orderings mutually exclude",
    { timeout: 30_000 },
    async () => {
        const fx = await createRaceFixture("git-revert");

        try {
            // --- Ordering 1: Git revert starts first (latched mid-dispatch) -> terminal open rejected ---
            writeFileSync(join(fx.repoA, "note.txt"), "dirty change 1\n", "utf8");
            const preflight1 = await fx.app.workspace.preflightRemoteRevert(
                fx.sessionA,
                fx.ownerUser,
                "note.txt",
            );

            assert.equal(preflight1.supported, true);
            assert.ok(preflight1.pin !== undefined);

            const restoreLatch = makeLatch();

            fx.envHooks.exec = async (machineId, argv) => {
                if (machineId === "machine-a" && argv[0] === "git" && argv.includes("restore")) {
                    restoreLatch.enter();
                    await restoreLatch.wait();
                }
            };

            let revertPromise: Promise<void> | undefined;

            try {
                revertPromise = fx.app.workspace.revertChange(
                    fx.sessionA,
                    fx.ownerUser,
                    "note.txt",
                    preflight1.pin,
                );
                await awaitLatchOrFailure(restoreLatch, revertPromise, "git restore");

                assert.equal(fx.runtime.hasBusySession("machine-a"), true);

                await assert.rejects(
                    () =>
                        fx.callTerminalRoute("open", "machine-a", {
                            confirmed: true,
                        }),
                    (error: unknown) => statusOf(error) === 409,
                );
                assert.equal(
                    fx.openTerminalCalls.filter((id) => id === "machine-a").length,
                    0,
                    "openTerminal must never dispatch while git restore is active",
                );
            } finally {
                restoreLatch.release();
                fx.envHooks.exec = undefined;

                if (revertPromise !== undefined) {
                    await revertPromise;
                }
            }

            assert.equal(readFileSync(join(fx.repoA, "note.txt"), "utf8"), "initial line\n");
            assert.equal(fx.runtime.hasBusySession("machine-a"), false);

            // --- Ordering 2: Terminal open starts first (latched mid-open) -> revert rejected before dispatch ---
            writeFileSync(join(fx.repoA, "note.txt"), "dirty change 2\n", "utf8");
            const preflight2 = await fx.app.workspace.preflightRemoteRevert(
                fx.sessionA,
                fx.ownerUser,
                "note.txt",
            );

            assert.equal(preflight2.supported, true);
            assert.ok(preflight2.pin !== undefined);

            // Also capture a direct EnvWorkspaceAccess instance BEFORE terminal open begins, to
            // prove that even an already-acquired access refuses to dispatch git restore.
            const directAccess = fx.runtime.provider.workspaceAccess?.(fx.cwdA);

            assert.ok(directAccess?.gitRevertChange !== undefined);

            const openLatch = makeLatch();

            fx.terminalHooks.onOpen = async (machineId) => {
                if (machineId === "machine-a") {
                    openLatch.enter();
                    await openLatch.wait();
                }
            };

            let openPromise: Promise<TerminalOpenResult> | undefined;

            try {
                const restoresBefore = countGitSubcommand(fx.execCalls, "machine-a", "restore");

                openPromise = fx.callTerminalRoute<TerminalOpenResult>("open", "machine-a", {
                    confirmed: true,
                });
                await awaitLatchOrFailure(openLatch, openPromise, "terminal open (revert)");

                assert.equal(
                    fx.runtime.provider.workspaceWriteCapabilities?.(fx.cwdA),
                    undefined,
                    "write capabilities must be withheld while terminal open is in flight",
                );

                // Workspace.revertChange is rejected before dispatching git restore.
                await assert.rejects(
                    () =>
                        fx.app.workspace.revertChange(
                            fx.sessionA,
                            fx.ownerUser,
                            "note.txt",
                            preflight2.pin,
                        ),
                    (error: unknown) => {
                        const status = statusOf(error);

                        return status === 400 || status === 409;
                    },
                );

                // Direct EnvWorkspaceAccess.gitRevertChange is also rejected at write gate before dispatch.
                await assert.rejects(
                    () => directAccess.gitRevertChange!({ pin: preflight2.pin! }),
                    (error: unknown) =>
                        error instanceof WorkspaceAccessError && error.code === "conflict",
                );

                assert.equal(
                    countGitSubcommand(fx.execCalls, "machine-a", "restore"),
                    restoresBefore,
                    "git restore must never dispatch while terminal open is latched",
                );
                assert.equal(readFileSync(join(fx.repoA, "note.txt"), "utf8"), "dirty change 2\n");
            } finally {
                openLatch.release();
                fx.terminalHooks.onOpen = undefined;

                if (openPromise !== undefined) {
                    const opened = await openPromise;

                    if (opened.ok) {
                        await fx.callTerminalRoute("close", "machine-a", {
                            sessionId: opened.sessionId,
                            capability: opened.capability,
                        });
                    }
                }
            }
        } finally {
            await fx.dispose();
        }
    },
);

test(
    "(b) overlapping Git branch switch and terminal open: both orderings mutually exclude",
    { timeout: 30_000 },
    async () => {
        const fx = await createRaceFixture("git-switch");

        try {
            // --- Ordering 1: Branch switch starts first (latched mid-dispatch) -> terminal open rejected ---
            const preflight1 = await fx.app.workspace.preflightRemoteSwitchBranch(
                fx.sessionA,
                fx.ownerUser,
                "feature",
            );

            assert.equal(preflight1.supported, true);
            assert.ok(preflight1.pin !== undefined);

            const switchLatch = makeLatch();

            fx.envHooks.exec = async (machineId, argv) => {
                if (machineId === "machine-a" && argv[0] === "git" && argv.includes("switch")) {
                    switchLatch.enter();
                    await switchLatch.wait();
                }
            };

            let switchPromise: Promise<{ branch: string }> | undefined;

            try {
                switchPromise = fx.app.workspace.switchBranch(fx.sessionA, fx.ownerUser, {
                    name: "feature",
                    confirm: preflight1.pin,
                });
                await awaitLatchOrFailure(switchLatch, switchPromise, "git switch");

                assert.equal(fx.runtime.hasBusySession("machine-a"), true);

                await assert.rejects(
                    () => fx.callTerminalRoute("open", "machine-a", { confirmed: true }),
                    (error: unknown) => statusOf(error) === 409,
                );
                assert.equal(
                    fx.openTerminalCalls.filter((id) => id === "machine-a").length,
                    0,
                    "openTerminal must never dispatch while git switch is active",
                );
            } finally {
                switchLatch.release();
                fx.envHooks.exec = undefined;

                if (switchPromise !== undefined) {
                    const switched = await switchPromise;

                    assert.equal(switched.branch, "feature");
                }
            }

            assert.equal(git(fx.repoA, ["branch", "--show-current"]).trim(), "feature");
            assert.equal(fx.runtime.hasBusySession("machine-a"), false);

            // --- Ordering 2: Terminal open starts first (latched mid-open) -> switch rejected before dispatch ---
            const preflight2 = await fx.app.workspace.preflightRemoteSwitchBranch(
                fx.sessionA,
                fx.ownerUser,
                "main",
            );

            assert.equal(preflight2.supported, true);
            assert.ok(preflight2.pin !== undefined);

            const directAccess = fx.runtime.provider.workspaceAccess?.(fx.cwdA);

            assert.ok(directAccess?.gitSwitchLocalBranch !== undefined);

            const openLatch = makeLatch();

            fx.terminalHooks.onOpen = async (machineId) => {
                if (machineId === "machine-a") {
                    openLatch.enter();
                    await openLatch.wait();
                }
            };

            let openPromise: Promise<TerminalOpenResult> | undefined;

            try {
                const switchesBefore = countGitSubcommand(fx.execCalls, "machine-a", "switch");

                openPromise = fx.callTerminalRoute<TerminalOpenResult>("open", "machine-a", {
                    confirmed: true,
                });
                await awaitLatchOrFailure(openLatch, openPromise, "terminal open (revert)");

                await assert.rejects(
                    () =>
                        fx.app.workspace.switchBranch(fx.sessionA, fx.ownerUser, {
                            name: "main",
                            confirm: preflight2.pin,
                        }),
                    (error: unknown) => {
                        const status = statusOf(error);

                        return status === 400 || status === 409;
                    },
                );

                await assert.rejects(
                    () => directAccess.gitSwitchLocalBranch!({ pin: preflight2.pin! }),
                    (error: unknown) =>
                        error instanceof WorkspaceAccessError && error.code === "conflict",
                );

                assert.equal(
                    countGitSubcommand(fx.execCalls, "machine-a", "switch"),
                    switchesBefore,
                    "git switch must never dispatch while terminal open is latched",
                );
                assert.equal(git(fx.repoA, ["branch", "--show-current"]).trim(), "feature");
            } finally {
                openLatch.release();
                fx.terminalHooks.onOpen = undefined;

                if (openPromise !== undefined) {
                    const opened = await openPromise;

                    if (opened.ok) {
                        await fx.callTerminalRoute("close", "machine-a", {
                            sessionId: opened.sessionId,
                            capability: opened.capability,
                        });
                    }
                }
            }
        } finally {
            await fx.dispose();
        }
    },
);

test(
    "(c) overlapping remote file upload and terminal open: staging/beforePublish and mid-open both exclude",
    { timeout: 30_000 },
    async () => {
        const fx = await createRaceFixture("upload");

        try {
            // --- Ordering 1a: Upload latched during remote staging (writeFile) -> terminal open rejected ---
            const gen1 = fx.app.workspaceGeneration(fx.cwdA);

            assert.ok(gen1 !== undefined);

            const stageLatch = makeLatch();

            fx.envHooks.writeFile = async (machineId, path) => {
                if (machineId === "machine-a" && path.includes(".staging-")) {
                    stageLatch.enter();
                    await stageLatch.wait();
                }
            };

            let upload1Promise: ReturnType<typeof fx.app.workspace.uploadRemoteFile> | undefined;

            try {
                upload1Promise = fx.app.workspace.uploadRemoteFile(fx.sessionA, fx.ownerUser, {
                    confirm: true,
                    expectedCwd: fx.cwdA,
                    expectedGeneration: gen1,
                    originalName: "staged.txt",
                    bytes: new TextEncoder().encode("staged payload"),
                });
                await awaitLatchOrFailure(stageLatch, upload1Promise, "upload staging");

                assert.equal(fx.runtime.hasBusySession("machine-a"), true);

                await assert.rejects(
                    () => fx.callTerminalRoute("open", "machine-a", { confirmed: true }),
                    (error: unknown) => statusOf(error) === 409,
                );
                assert.equal(
                    fx.openTerminalCalls.filter((id) => id === "machine-a").length,
                    0,
                    "openTerminal must never dispatch while upload staging is active",
                );
            } finally {
                stageLatch.release();
                fx.envHooks.writeFile = undefined;

                if (upload1Promise !== undefined) {
                    const uploaded = await upload1Promise;

                    assert.ok(existsSync(join(fx.repoA, uploaded.relativePath)));
                }
            }

            assert.equal(fx.runtime.hasBusySession("machine-a"), false);

            // --- Ordering 1b: Upload latched at final publish (`ln -P -T --` / `/bin/link`) -> terminal open rejected ---
            const gen2 = fx.app.workspaceGeneration(fx.cwdA);

            assert.ok(gen2 !== undefined);

            const publishLatch = makeLatch();

            fx.envHooks.exec = async (machineId, argv) => {
                if (machineId === "machine-a" && isUploadPublishArgv(argv, HOST_PLATFORM)) {
                    publishLatch.enter();
                    await publishLatch.wait();
                }
            };

            let upload2Promise: ReturnType<typeof fx.app.workspace.uploadRemoteFile> | undefined;

            try {
                upload2Promise = fx.app.workspace.uploadRemoteFile(fx.sessionA, fx.ownerUser, {
                    confirm: true,
                    expectedCwd: fx.cwdA,
                    expectedGeneration: gen2,
                    originalName: "publish.txt",
                    bytes: new TextEncoder().encode("publish payload"),
                });
                await awaitLatchOrFailure(publishLatch, upload2Promise, "upload publish");

                assert.equal(fx.runtime.hasBusySession("machine-a"), true);

                await assert.rejects(
                    () => fx.callTerminalRoute("open", "machine-a", { confirmed: true }),
                    (error: unknown) => statusOf(error) === 409,
                );
                assert.equal(
                    fx.openTerminalCalls.filter((id) => id === "machine-a").length,
                    0,
                    "openTerminal must never dispatch while upload publish is active",
                );
            } finally {
                publishLatch.release();
                fx.envHooks.exec = undefined;

                if (upload2Promise !== undefined) {
                    const uploaded = await upload2Promise;

                    assert.ok(existsSync(join(fx.repoA, uploaded.relativePath)));
                }
            }

            // --- Ordering 2: Terminal open latched mid-open -> upload rejected before staging/publish ---
            const gen3 = fx.app.workspaceGeneration(fx.cwdA);

            assert.ok(gen3 !== undefined);

            const directAccess = fx.runtime.provider.workspaceAccess?.(fx.cwdA);

            assert.ok(directAccess?.uploadSessionFile !== undefined);

            const openLatch = makeLatch();

            fx.terminalHooks.onOpen = async (machineId) => {
                if (machineId === "machine-a") {
                    openLatch.enter();
                    await openLatch.wait();
                }
            };

            let openPromise: Promise<TerminalOpenResult> | undefined;

            try {
                const writesBefore = fx.writeFileCalls.filter(
                    (c) => c.machineId === "machine-a",
                ).length;
                const execsBefore = fx.execCalls.filter((c) => c.machineId === "machine-a").length;
                let streamRead = false;

                openPromise = fx.callTerminalRoute<TerminalOpenResult>("open", "machine-a", {
                    confirmed: true,
                });
                await awaitLatchOrFailure(openLatch, openPromise, "terminal open (revert)");

                // Workspace.uploadRemoteFile rejects before reading bytes or touching remote.
                await assert.rejects(
                    () =>
                        fx.app.workspace.uploadRemoteFile(fx.sessionA, fx.ownerUser, {
                            confirm: true,
                            expectedCwd: fx.cwdA,
                            expectedGeneration: gen3,
                            originalName: "blocked.txt",
                            bytes: (async function* () {
                                streamRead = true;
                                yield new TextEncoder().encode("never");
                            })(),
                        }),
                    (error: unknown) => {
                        const status = statusOf(error);

                        return status === 400 || status === 409;
                    },
                );

                // Direct EnvWorkspaceAccess.uploadSessionFile rejects at write gate before reading bytes or remote I/O.
                await assert.rejects(
                    () =>
                        directAccess.uploadSessionFile!({
                            sessionId: Number(fx.sessionA),
                            originalName: "blocked-direct.txt",
                            bytes: (async function* () {
                                streamRead = true;
                                yield new TextEncoder().encode("never");
                            })(),
                        }),
                    (error: unknown) =>
                        error instanceof WorkspaceAccessError && error.code === "conflict",
                );

                assert.equal(
                    streamRead,
                    false,
                    "upload stream must not be consumed while terminal is opening",
                );
                assert.equal(
                    fx.writeFileCalls.filter((c) => c.machineId === "machine-a").length,
                    writesBefore,
                    "no remote staging writes may occur while terminal open is latched",
                );
                assert.equal(
                    fx.execCalls.filter((c) => c.machineId === "machine-a").length,
                    execsBefore,
                    "no remote upload helper commands may dispatch while terminal open is latched",
                );
            } finally {
                openLatch.release();
                fx.terminalHooks.onOpen = undefined;

                if (openPromise !== undefined) {
                    const opened = await openPromise;

                    if (opened.ok) {
                        await fx.callTerminalRoute("close", "machine-a", {
                            sessionId: opened.sessionId,
                            capability: opened.capability,
                        });
                    }
                }
            }
        } finally {
            await fx.dispose();
        }
    },
);

test(
    "(d) unrelated machines remain unaffected during active M5 write or latched/open terminal",
    { timeout: 30_000 },
    async () => {
        const fx = await createRaceFixture("cross-machine");

        try {
            // --- Part 1: Latched M5 write on machine-a does NOT block terminal or M5 write on machine-b ---
            writeFileSync(join(fx.repoA, "note.txt"), "dirty a\n", "utf8");
            writeFileSync(join(fx.repoB, "note.txt"), "dirty b\n", "utf8");

            const preflightA = await fx.app.workspace.preflightRemoteRevert(
                fx.sessionA,
                fx.ownerUser,
                "note.txt",
            );
            const preflightB = await fx.app.workspace.preflightRemoteRevert(
                fx.sessionB,
                fx.ownerUser,
                "note.txt",
            );

            assert.equal(preflightA.supported, true);
            assert.equal(preflightB.supported, true);

            const latchA = makeLatch();

            fx.envHooks.exec = async (machineId, argv) => {
                if (machineId === "machine-a" && argv[0] === "git" && argv.includes("restore")) {
                    latchA.enter();
                    await latchA.wait();
                }
            };

            let revertAPromise: Promise<void> | undefined;

            try {
                revertAPromise = fx.app.workspace.revertChange(
                    fx.sessionA,
                    fx.ownerUser,
                    "note.txt",
                    preflightA.pin,
                );
                await awaitLatchOrFailure(latchA, revertAPromise, "cross-machine restore");

                assert.equal(fx.runtime.hasBusySession("machine-a"), true);
                assert.equal(fx.runtime.hasBusySession("machine-b"), false);

                // M5 write on machine-b succeeds while machine-a's restore is latched.
                await fx.app.workspace.revertChange(
                    fx.sessionB,
                    fx.ownerUser,
                    "note.txt",
                    preflightB.pin,
                );
                assert.equal(readFileSync(join(fx.repoB, "note.txt"), "utf8"), "initial line\n");

                // Terminal open on machine-b also succeeds while machine-a's restore is latched.
                const openedB = await fx.callTerminalRoute<TerminalOpenResult>(
                    "open",
                    "machine-b",
                    { confirmed: true },
                );

                assert.equal(openedB.ok, true);

                if (openedB.ok) {
                    await fx.callTerminalRoute("close", "machine-b", {
                        sessionId: openedB.sessionId,
                        capability: openedB.capability,
                    });
                }
            } finally {
                latchA.release();
                fx.envHooks.exec = undefined;

                if (revertAPromise !== undefined) {
                    await revertAPromise;
                }
            }

            // --- Part 2: Latched/open terminal on machine-a does NOT block or invalidate machine-b M5 writes ---
            writeFileSync(join(fx.repoB, "note.txt"), "dirty b 2\n", "utf8");
            const genBBefore = fx.app.workspaceGeneration(fx.cwdB);
            const revertPinB = await fx.app.workspace.preflightRemoteRevert(
                fx.sessionB,
                fx.ownerUser,
                "note.txt",
            );
            const switchPinB = await fx.app.workspace.preflightRemoteSwitchBranch(
                fx.sessionB,
                fx.ownerUser,
                "feature",
            );

            assert.ok(genBBefore !== undefined);
            assert.equal(revertPinB.supported, true);
            assert.equal(switchPinB.supported, true);

            const openLatchA = makeLatch();

            fx.terminalHooks.onOpen = async (machineId) => {
                if (machineId === "machine-a") {
                    openLatchA.enter();
                    await openLatchA.wait();
                }
            };

            let openAPromise: Promise<TerminalOpenResult> | undefined;

            try {
                openAPromise = fx.callTerminalRoute<TerminalOpenResult>("open", "machine-a", {
                    confirmed: true,
                });
                await awaitLatchOrFailure(openLatchA, openAPromise, "cross-machine terminal open");

                // Machine B's generation and write capabilities are completely untouched!
                assert.equal(
                    fx.app.workspaceGeneration(fx.cwdB),
                    genBBefore,
                    "opening terminal on machine-a must not invalidate machine-b generation",
                );
                assert.deepEqual(fx.runtime.provider.workspaceWriteCapabilities?.(fx.cwdB), {
                    revertChange: true,
                    switchLocalBranch: true,
                    uploadFile: true,
                });

                // All three M5 writes on machine-b succeed using pre-existing pins/generation while machine-a terminal is mid-open!
                await fx.app.workspace.revertChange(
                    fx.sessionB,
                    fx.ownerUser,
                    "note.txt",
                    revertPinB.pin,
                );
                assert.equal(readFileSync(join(fx.repoB, "note.txt"), "utf8"), "initial line\n");

                const switchedB = await fx.app.workspace.switchBranch(fx.sessionB, fx.ownerUser, {
                    name: "feature",
                    confirm: switchPinB.pin,
                });

                assert.equal(switchedB.branch, "feature");

                const uploadedB = await fx.app.workspace.uploadRemoteFile(
                    fx.sessionB,
                    fx.ownerUser,
                    {
                        confirm: true,
                        expectedCwd: fx.cwdB,
                        expectedGeneration: genBBefore,
                        originalName: "cross-machine.txt",
                        bytes: new TextEncoder().encode("independent machine B"),
                    },
                );

                assert.ok(existsSync(join(fx.repoB, uploadedB.relativePath)));
            } finally {
                openLatchA.release();
                fx.terminalHooks.onOpen = undefined;

                if (openAPromise !== undefined) {
                    const openedA = await openAPromise;

                    if (openedA.ok) {
                        await fx.callTerminalRoute("close", "machine-a", {
                            sessionId: openedA.sessionId,
                            capability: openedA.capability,
                        });
                    }
                }
            }
        } finally {
            await fx.dispose();
        }
    },
);

test(
    "(e) cleanup and release after terminal open failure, abort, close, natural exit, and M5 write success/failure",
    { timeout: 30_000 },
    async () => {
        const fx = await createRaceFixture("cleanup");

        try {
            // 1. Terminal open failure releases reservation -> M5 write succeeds again.
            fx.terminalHooks.onOpen = async () => ({
                failWith: new Error("simulated PTY start failure"),
            });
            const failedOpen = await fx.callTerminalRoute<TerminalOpenResult>("open", "machine-a", {
                confirmed: true,
            });

            fx.terminalHooks.onOpen = undefined;
            assert.equal(failedOpen.ok, false);
            assert.deepEqual(fx.runtime.provider.workspaceWriteCapabilities?.(fx.cwdA), {
                revertChange: true,
                switchLocalBranch: true,
                uploadFile: true,
            });

            const genAfterFail = fx.app.workspaceGeneration(fx.cwdA);

            assert.ok(genAfterFail !== undefined);
            const uploadAfterFail = await fx.app.workspace.uploadRemoteFile(
                fx.sessionA,
                fx.ownerUser,
                {
                    confirm: true,
                    expectedCwd: fx.cwdA,
                    expectedGeneration: genAfterFail,
                    originalName: "after-fail.txt",
                    bytes: new TextEncoder().encode("ok after fail"),
                },
            );

            assert.ok(existsSync(join(fx.repoA, uploadAfterFail.relativePath)));

            // 2. Terminal open cancellation/abort releases reservation -> M5 write succeeds again.
            const abortLatch = makeLatch();
            const abortController = new AbortController();

            fx.terminalHooks.onOpen = async (_id, signal) => {
                abortLatch.enter();
                await new Promise<void>((resolve) => {
                    if (signal?.aborted) {
                        resolve();

                        return;
                    }

                    const onAbort = (): void => resolve();

                    signal?.addEventListener("abort", onAbort, { once: true });
                    void abortLatch.wait().then(() => {
                        signal?.removeEventListener("abort", onAbort);
                        resolve();
                    });
                });
            };

            try {
                const abortedOpenPromise = fx.callTerminalRoute(
                    "open",
                    "machine-a",
                    { confirmed: true },
                    abortController.signal,
                );

                await abortLatch.entered;
                assert.equal(fx.runtime.provider.workspaceWriteCapabilities?.(fx.cwdA), undefined);

                abortController.abort(makeAbortError("caller cancelled"));
                await assert.rejects(() => abortedOpenPromise);
            } finally {
                abortLatch.release();
                fx.terminalHooks.onOpen = undefined;
            }

            assert.deepEqual(fx.runtime.provider.workspaceWriteCapabilities?.(fx.cwdA), {
                revertChange: true,
                switchLocalBranch: true,
                uploadFile: true,
            });

            const genAfterAbort = fx.app.workspaceGeneration(fx.cwdA);

            assert.ok(genAfterAbort !== undefined);
            const uploadAfterAbort = await fx.app.workspace.uploadRemoteFile(
                fx.sessionA,
                fx.ownerUser,
                {
                    confirm: true,
                    expectedCwd: fx.cwdA,
                    expectedGeneration: genAfterAbort,
                    originalName: "after-abort.txt",
                    bytes: new TextEncoder().encode("ok after abort"),
                },
            );

            assert.ok(existsSync(join(fx.repoA, uploadAfterAbort.relativePath)));

            // 3. Terminal open -> explicit close releases reservation -> M5 write succeeds again.
            const opened1 = await fx.callTerminalRoute<TerminalOpenResult>("open", "machine-a", {
                confirmed: true,
            });

            assert.equal(opened1.ok, true);
            assert.equal(fx.runtime.provider.workspaceWriteCapabilities?.(fx.cwdA), undefined);

            if (opened1.ok) {
                await fx.callTerminalRoute("close", "machine-a", {
                    sessionId: opened1.sessionId,
                    capability: opened1.capability,
                });
            }

            assert.deepEqual(fx.runtime.provider.workspaceWriteCapabilities?.(fx.cwdA), {
                revertChange: true,
                switchLocalBranch: true,
                uploadFile: true,
            });

            writeFileSync(join(fx.repoA, "note.txt"), "dirty after close\n", "utf8");
            const revertAfterClose = await fx.app.workspace.preflightRemoteRevert(
                fx.sessionA,
                fx.ownerUser,
                "note.txt",
            );

            assert.equal(revertAfterClose.supported, true);
            await fx.app.workspace.revertChange(
                fx.sessionA,
                fx.ownerUser,
                "note.txt",
                revertAfterClose.pin,
            );
            assert.equal(readFileSync(join(fx.repoA, "note.txt"), "utf8"), "initial line\n");

            // 4. Terminal open -> natural PTY exit releases reservation -> M5 write succeeds again.
            const opened2 = await fx.callTerminalRoute<TerminalOpenResult>("open", "machine-a", {
                confirmed: true,
            });

            assert.equal(opened2.ok, true);
            assert.equal(fx.runtime.provider.workspaceWriteCapabilities?.(fx.cwdA), undefined);

            const latestTerminal = fx.controlledTerminals.at(-1);

            assert.ok(latestTerminal !== undefined);
            latestTerminal.triggerExit(0);
            // Allow the term.exited microtask handler to run.
            await Promise.resolve();
            await Promise.resolve();

            assert.deepEqual(fx.runtime.provider.workspaceWriteCapabilities?.(fx.cwdA), {
                revertChange: true,
                switchLocalBranch: true,
                uploadFile: true,
            });

            const switchAfterExit = await fx.app.workspace.preflightRemoteSwitchBranch(
                fx.sessionA,
                fx.ownerUser,
                "feature",
            );

            assert.equal(switchAfterExit.supported, true);
            await fx.app.workspace.switchBranch(fx.sessionA, fx.ownerUser, {
                name: "feature",
                confirm: switchAfterExit.pin,
            });
            assert.equal(git(fx.repoA, ["branch", "--show-current"]).trim(), "feature");

            // 5. M5 write failure releases busy state -> terminal open succeeds again.
            const genBeforeFailWrite = fx.app.workspaceGeneration(fx.cwdA);

            assert.ok(genBeforeFailWrite !== undefined);
            fx.envHooks.failWriteFile = (machineId, path) =>
                machineId === "machine-a" && path.includes(".staging-")
                    ? "simulated staging write failure"
                    : undefined;

            try {
                await assert.rejects(() =>
                    fx.app.workspace.uploadRemoteFile(fx.sessionA, fx.ownerUser, {
                        confirm: true,
                        expectedCwd: fx.cwdA,
                        expectedGeneration: genBeforeFailWrite,
                        originalName: "will-fail.txt",
                        bytes: new TextEncoder().encode("fail me"),
                    }),
                );
            } finally {
                fx.envHooks.failWriteFile = undefined;
            }

            assert.equal(fx.runtime.hasBusySession("machine-a"), false);

            const openedAfterWriteFailure = await fx.callTerminalRoute<TerminalOpenResult>(
                "open",
                "machine-a",
                { confirmed: true },
            );

            assert.equal(openedAfterWriteFailure.ok, true);

            if (openedAfterWriteFailure.ok) {
                await fx.callTerminalRoute("close", "machine-a", {
                    sessionId: openedAfterWriteFailure.sessionId,
                    capability: openedAfterWriteFailure.capability,
                });
            }
        } finally {
            await fx.dispose();
        }
    },
);

test(
    "(f) M5 mutations already past initial workspaceWriteCapabilities (suspended at requireDriver) reject with 409 when terminal open latches mid-open",
    { timeout: 30_000 },
    async () => {
        const fx = await createRaceFixture("mid-driver");
        const origRequireDriver = fx.app.requireDriver.bind(fx.app);

        try {
            // 1. Git revert suspended at requireDriver when terminal open starts and latches mid-open.
            writeFileSync(join(fx.repoA, "note.txt"), "dirty mid-driver\n", "utf8");
            const revertPre = await fx.app.workspace.preflightRemoteRevert(
                fx.sessionA,
                fx.ownerUser,
                "note.txt",
            );

            assert.equal(revertPre.supported, true);
            assert.ok(revertPre.pin !== undefined);

            {
                const driverLatch = makeLatch();
                const openLatch = makeLatch();
                const restoresBefore = countGitSubcommand(fx.execCalls, "machine-a", "restore");

                fx.app.requireDriver = async (id, user) => {
                    driverLatch.enter();
                    await driverLatch.wait();

                    return await origRequireDriver(id, user);
                };

                fx.terminalHooks.onOpen = async (machineId) => {
                    if (machineId === "machine-a") {
                        openLatch.enter();
                        await openLatch.wait();
                    }
                };

                let openPromise: Promise<TerminalOpenResult> | undefined;

                try {
                    const revertPromise = fx.app.workspace.revertChange(
                        fx.sessionA,
                        fx.ownerUser,
                        "note.txt",
                        revertPre.pin,
                    );

                    await awaitLatchOrFailure(driverLatch, revertPromise, "revert requireDriver");

                    openPromise = fx.callTerminalRoute<TerminalOpenResult>("open", "machine-a", {
                        confirmed: true,
                    });
                    await awaitLatchOrFailure(
                        openLatch,
                        openPromise,
                        "terminal open (mid-driver revert)",
                    );

                    driverLatch.release();
                    await assert.rejects(
                        () => revertPromise,
                        (error: unknown) => statusOf(error) === 409,
                    );
                    assert.equal(
                        countGitSubcommand(fx.execCalls, "machine-a", "restore"),
                        restoresBefore,
                    );
                    assert.equal(
                        readFileSync(join(fx.repoA, "note.txt"), "utf8"),
                        "dirty mid-driver\n",
                    );
                } finally {
                    driverLatch.release();
                    openLatch.release();
                    fx.app.requireDriver = origRequireDriver;
                    fx.terminalHooks.onOpen = undefined;

                    if (openPromise !== undefined) {
                        const opened = await openPromise;

                        if (opened.ok) {
                            await fx.callTerminalRoute("close", "machine-a", {
                                sessionId: opened.sessionId,
                                capability: opened.capability,
                            });
                        }
                    }
                }
            }

            // 2. Git branch switch suspended at requireDriver when terminal open starts and latches mid-open.
            const switchPre = await fx.app.workspace.preflightRemoteSwitchBranch(
                fx.sessionA,
                fx.ownerUser,
                "feature",
            );

            assert.equal(switchPre.supported, true);
            assert.ok(switchPre.pin !== undefined);

            {
                const driverLatch = makeLatch();
                const openLatch = makeLatch();
                const switchesBefore = countGitSubcommand(fx.execCalls, "machine-a", "switch");

                fx.app.requireDriver = async (id, user) => {
                    driverLatch.enter();
                    await driverLatch.wait();

                    return await origRequireDriver(id, user);
                };

                fx.terminalHooks.onOpen = async (machineId) => {
                    if (machineId === "machine-a") {
                        openLatch.enter();
                        await openLatch.wait();
                    }
                };

                let openPromise: Promise<TerminalOpenResult> | undefined;

                try {
                    const switchPromise = fx.app.workspace.switchBranch(fx.sessionA, fx.ownerUser, {
                        name: "feature",
                        confirm: switchPre.pin,
                    });

                    await awaitLatchOrFailure(driverLatch, switchPromise, "switch requireDriver");

                    openPromise = fx.callTerminalRoute<TerminalOpenResult>("open", "machine-a", {
                        confirmed: true,
                    });
                    await awaitLatchOrFailure(
                        openLatch,
                        openPromise,
                        "terminal open (mid-driver switch)",
                    );

                    driverLatch.release();
                    await assert.rejects(
                        () => switchPromise,
                        (error: unknown) => statusOf(error) === 409,
                    );
                    assert.equal(
                        countGitSubcommand(fx.execCalls, "machine-a", "switch"),
                        switchesBefore,
                    );
                    assert.equal(git(fx.repoA, ["branch", "--show-current"]).trim(), "main");
                } finally {
                    driverLatch.release();
                    openLatch.release();
                    fx.app.requireDriver = origRequireDriver;
                    fx.terminalHooks.onOpen = undefined;

                    if (openPromise !== undefined) {
                        const opened = await openPromise;

                        if (opened.ok) {
                            await fx.callTerminalRoute("close", "machine-a", {
                                sessionId: opened.sessionId,
                                capability: opened.capability,
                            });
                        }
                    }
                }
            }

            // 3. Remote file upload suspended at requireDriver when terminal open starts and latches mid-open.
            const uploadGen = fx.app.workspaceGeneration(fx.cwdA);

            assert.ok(uploadGen !== undefined);

            {
                const driverLatch = makeLatch();
                const openLatch = makeLatch();
                const writesBefore = fx.writeFileCalls.filter(
                    (c) => c.machineId === "machine-a",
                ).length;
                let streamRead = false;

                fx.app.requireDriver = async (id, user) => {
                    driverLatch.enter();
                    await driverLatch.wait();

                    return await origRequireDriver(id, user);
                };

                fx.terminalHooks.onOpen = async (machineId) => {
                    if (machineId === "machine-a") {
                        openLatch.enter();
                        await openLatch.wait();
                    }
                };

                let openPromise: Promise<TerminalOpenResult> | undefined;

                try {
                    const uploadPromise = fx.app.workspace.uploadRemoteFile(
                        fx.sessionA,
                        fx.ownerUser,
                        {
                            confirm: true,
                            expectedCwd: fx.cwdA,
                            expectedGeneration: uploadGen,
                            originalName: "mid-driver.txt",
                            bytes: (async function* () {
                                streamRead = true;
                                yield new TextEncoder().encode("never staged");
                            })(),
                        },
                    );

                    await awaitLatchOrFailure(driverLatch, uploadPromise, "upload requireDriver");

                    openPromise = fx.callTerminalRoute<TerminalOpenResult>("open", "machine-a", {
                        confirmed: true,
                    });
                    await awaitLatchOrFailure(
                        openLatch,
                        openPromise,
                        "terminal open (mid-driver upload)",
                    );

                    driverLatch.release();
                    await assert.rejects(
                        () => uploadPromise,
                        (error: unknown) => statusOf(error) === 409,
                    );
                    assert.equal(streamRead, false);
                    assert.equal(
                        fx.writeFileCalls.filter((c) => c.machineId === "machine-a").length,
                        writesBefore,
                    );
                } finally {
                    driverLatch.release();
                    openLatch.release();
                    fx.app.requireDriver = origRequireDriver;
                    fx.terminalHooks.onOpen = undefined;

                    if (openPromise !== undefined) {
                        const opened = await openPromise;

                        if (opened.ok) {
                            await fx.callTerminalRoute("close", "machine-a", {
                                sessionId: opened.sessionId,
                                capability: opened.capability,
                            });
                        }
                    }
                }
            }
        } finally {
            fx.app.requireDriver = origRequireDriver;
            await fx.dispose();
        }
    },
);

test(
    "(g) upload publish latch matcher matches platform no-clobber link argv including Darwin /bin/link",
    { timeout: 10_000 },
    async () => {
        const stagePath = "/repo/.pi-pocket-uploads/session-1/.staging-1/publish.txt";
        const destPath = "/repo/.pi-pocket-uploads/session-1/publish.txt";
        const darwinPublish = noClobberLinkArgv("darwin", stagePath, destPath);
        const linuxPublish = noClobberLinkArgv("linux", stagePath, destPath);
        const androidPublish = noClobberLinkArgv("android", stagePath, destPath);

        assert.deepEqual(darwinPublish, ["/bin/link", stagePath, destPath]);
        assert.deepEqual(linuxPublish, ["ln", "-P", "-T", "--", stagePath, destPath]);
        assert.deepEqual(androidPublish, ["ln", "-P", "-T", "--", stagePath, destPath]);

        assert.equal(isUploadPublishArgv(darwinPublish, "darwin"), true);
        assert.equal(isUploadPublishArgv(linuxPublish, "linux"), true);
        assert.equal(isUploadPublishArgv(androidPublish, "android"), true);

        // Must reject cross-platform argv, non-publish helpers, and legacy/invalid link forms.
        assert.equal(isUploadPublishArgv(linuxPublish, "darwin"), false);
        assert.equal(isUploadPublishArgv(darwinPublish, "linux"), false);
        assert.equal(isUploadPublishArgv(["/bin/ln", stagePath, destPath], "darwin"), false);
        assert.equal(
            isUploadPublishArgv(["/bin/link", "--", stagePath, destPath], "darwin"),
            false,
        );
        assert.equal(isUploadPublishArgv(["/bin/chmod", "--", "0600", stagePath], "darwin"), false);
        assert.equal(
            isUploadPublishArgv(["/bin/rmdir", "--", "/repo/.staging-1"], "darwin"),
            false,
        );
        assert.equal(isUploadPublishArgv(["chmod", "--", "0600", stagePath], "linux"), false);

        // Deterministically verify a Darwin publish helper sequence hits the latch before finishing.
        const publishLatch = makeLatch();
        const darwinSequence: readonly (readonly string[])[] = [
            ["/usr/bin/id", "-u"],
            ["/bin/mkdir", "-m", "0700", "--", "/repo/.pi-pocket-uploads/session-1"],
            [
                "/usr/bin/stat",
                "-f",
                "%d:%i:%Xp:%u:%z:%l",
                "--",
                "/repo/.pi-pocket-uploads/session-1",
            ],
            ["/bin/chmod", "--", "0600", stagePath],
            darwinPublish,
            ["/bin/rmdir", "--", "/repo/.pi-pocket-uploads/session-1/.staging-1"],
        ];
        let latchedArgv: readonly string[] | undefined;

        const simulatedUpload = (async () => {
            for (const argv of darwinSequence) {
                if (isUploadPublishArgv(argv, "darwin")) {
                    latchedArgv = argv;
                    publishLatch.enter();
                    await publishLatch.wait();
                }
            }
        })();

        try {
            await awaitLatchOrFailure(publishLatch, simulatedUpload, "darwin upload publish");
            assert.deepEqual(latchedArgv, darwinPublish);
        } finally {
            publishLatch.release();
            await simulatedUpload;
        }
    },
);
