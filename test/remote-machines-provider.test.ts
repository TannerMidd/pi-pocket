import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    err,
    type ExecutionEnv,
    ExecutionError,
    FileError,
    ok,
} from "@earendil-works/pi-durable/env";
import { HttpError } from "../src/server/errors.ts";
import createRemoteMachines, {
    createRemoteMachinesRuntime,
    type RemoteMachinesOptions,
} from "../src/server/extensions/remote-machines.ts";
import {
    hasAcceptedKey,
    hostKeyAlias,
    KnownHostsCache,
} from "../src/server/extensions/remote-machines/connections.ts";
import { MachineRegistry } from "../src/server/extensions/remote-machines/registry.ts";
import { INVALID_REMOTE_PATH_MESSAGE } from "../src/server/extensions/remote-machines/runtime.ts";
import {
    findProcessesByMarker,
    liveRecordedPids,
    startSshdOrSkip,
    wrapSsh,
} from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const currentUser = userInfo().username;
const { fixture, skip } = await startSshdOrSkip({ baseDir: root });

after(async () => {
    await fixture?.stop();
    cleanUp();
});

function countRecordedPids(pidFile: string): number {
    if (!existsSync(pidFile)) {
        return 0;
    }

    return readFileSync(pidFile, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim() !== "").length;
}

async function allocateClosedLoopbackPort(): Promise<number> {
    const server = createServer();

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });

    const address = server.address();

    await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
    });

    if (address === null || typeof address === "string") {
        throw new Error("Could not allocate a loopback port");
    }

    return address.port;
}

async function startBlackholeServer(): Promise<{
    port: number;
    close: () => Promise<void>;
}> {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => {
            sockets.delete(socket);
        });
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });

    const address = server.address();

    if (address === null || typeof address === "string") {
        throw new Error("Could not bind blackhole TCP server");
    }

    return {
        port: address.port,
        close: async () => {
            for (const socket of sockets) {
                socket.destroy();
            }

            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

function writeDummyAcceptedKey(knownHostsFile: string, machineId: string): void {
    mkdirSync(join(knownHostsFile, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(
        knownHostsFile,
        `${hostKeyAlias(machineId)} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForUnitTestOnly12345678901234567890\n`,
        { mode: 0o600 },
    );
}

function attachFactory(app: App, options?: RemoteMachinesOptions) {
    const runtime = createRemoteMachinesRuntime({ dataDir: app.dataDir }, options);
    const unregister = app.registerWorkspaceProvider("ssh", runtime.provider);

    return {
        runtime,
        unregister,
    };
}

test("rule 32: module is off by default, ssh:// fails closed, and enabling with no machine creates nothing under x.pocket-remote", async () => {
    const dataDir = join(root, "prov-rule32");
    const first = await openApp(scriptedModel(), dataDir);

    try {
        // Off by default: resolveCwd -> 400.
        await assert.rejects(
            () => first.resolveCwd("ssh://box/tmp"),
            (error: unknown) => error instanceof HttpError && error.status === 400,
        );

        // Create a stored ssh:// session via a temporary provider, then remove the provider.
        const removeTemp = first.registerWorkspaceProvider("ssh", {
            isolated: true,
            env: () => {
                throw new Error("unused");
            },
            resolveCwd: async (cwd) => cwd,
        });
        const sessionId = await newSession(first, "ssh://box/tmp");

        removeTemp();
        assert.equal(first.cwdOf(sessionId), "ssh://box/tmp");

        // With the module off, the stored session has the generic Slice 1 unavailable reason.
        const reason = first.workspaceUnavailable("ssh://box/tmp");

        assert.equal(typeof reason, "string");
        assert.match(reason!, /\bssh\b/);
        assert.match(reason!, /off or not installed/i);
        assert.match(reason!, /Menu → Extensions/);

        // Turning the module on with zero machines creates nothing under x.pocket-remote.
        assert.equal(existsSync(join(dataDir, "x.pocket-remote")), false);
        await first.setExtensionEnabled(owner(first), "remote-machines.ts", true);
        assert.equal(existsSync(join(dataDir, "x.pocket-remote")), false);

        // Stored session is now reported by the ssh provider as removed / not configured.
        const afterOn = first.workspaceUnavailable("ssh://box/tmp");

        assert.equal(typeof afterOn, "string");
        assert.match(afterOn!, /removed|not configured/i);
    } finally {
        await first.close();
    }
});

test("older server guard: missing host.closing skips provider registration and emits restart notice", () => {
    const notices: { level: string; message: string }[] = [];
    let registered = false;
    const fakeHost = {
        dataDir: join(root, "prov-old-server"),
        registerWorkspaceProvider: () => {
            registered = true;

            return () => {};
        },
        notice: (level: string, message: string) => {
            notices.push({ level, message });
        },
    };
    const fakeWeb = {
        client: () => {},
        route: () => {},
        send: () => {},
        error: (status: number, message: string) => new HttpError(status, message),
        onDispose: () => {},
    };

    createRemoteMachines(fakeHost as never, fakeWeb as never);
    assert.equal(registered, false);
    assert.ok(
        notices.some((n) => n.level === "warning" && /restart/i.test(n.message)),
        "expected a warning notice saying a restart is needed",
    );
});

test("hasAcceptedKey recognizes plain entries and @cert-authority patterns and ignores @revoked", () => {
    const file = join(root, "kh-cert-check");

    writeFileSync(
        file,
        [
            "# comment",
            "@revoked pocket-revoked ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIrevoked",
            "@cert-authority pocket-ca-*,!pocket-ca-blocked ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIca",
            "pocket-plain ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIplain",
            "",
        ].join("\n"),
        { mode: 0o600 },
    );

    assert.equal(hasAcceptedKey(file, "pocket-plain"), true);
    assert.equal(hasAcceptedKey(file, "pocket-ca-dev"), true);
    assert.equal(hasAcceptedKey(file, "pocket-ca-blocked"), false);
    assert.equal(hasAcceptedKey(file, "pocket-revoked"), false);
    assert.equal(hasAcceptedKey(file, "pocket-other"), false);
});

test(
    "rule 9 and rule 3: bad addresses and unaccepted host keys fail closed with zero ssh processes started",
    { skip },
    async () => {
        const dataDir = join(root, "prov-r9-r3");
        const workDir = join(root, "prov-r9-r3-work");
        const pidFile = join(root, "prov-r9-r3.pids");

        mkdirSync(workDir, { recursive: true });

        const sshWrapper = wrapSsh(join(root, "prov-r9-r3-wrap"), pidFile);
        const app = await openApp(scriptedModel(), dataDir);
        const { runtime, unregister } = attachFactory(app, { ssh: sshWrapper });

        try {
            await runtime.registry.add({
                id: "box",
                name: "Test Box",
                host: "127.0.0.1",
                port: fixture!.port,
                user: currentUser,
                identityFile: fixture!.userKeyFile,
            });

            // Rule 9: every bad address from part 1 -> 400 and 0 ssh processes.
            for (const bad of [
                "ssh://evil.example/x",
                "ssh://-oProxyCommand=x/y",
                "ssh://a b/x",
                "ssh://user@host/x",
                "ssh://dev:22/x",
                "SSH://dev/x",
                "ssh://dev",
                "ssh://dev/",
                "ssh://Dev/x",
                "ssh://box/a\nb",
                "ssh://unknown-box/tmp",
            ]) {
                await assert.rejects(
                    () => app.resolveCwd(bad),
                    (error: unknown) => error instanceof HttpError && error.status === 400,
                    `app.resolveCwd(${JSON.stringify(bad)}) must reject with 400`,
                );
            }

            assert.equal(countRecordedPids(pidFile), 0, "rule 9 must start no ssh process");

            // Rule 3: stored machine with no accepted key -> resolveCwd refused, exec fails with reason, 0 ssh processes.
            const targetUri = `ssh://box${workDir}`;

            await assert.rejects(
                () => app.resolveCwd(targetUri),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /not trusted/i.test(error.message),
            );

            const unavailableReason = app.workspaceUnavailable(targetUri);

            assert.equal(typeof unavailableReason, "string");
            assert.match(unavailableReason!, /not trusted/i);

            // Create a session while temporarily accepting, then remove the key to test app.envFor on an existing session.
            const tempRemove = app.registerWorkspaceProvider("ssh", {
                isolated: true,
                env: (cwd) => runtime.provider.env(cwd),
                resolveCwd: async (cwd) => cwd,
            });
            const sessionId = await newSession(app, targetUri);

            tempRemove();

            const execResult = await app.envFor(sessionId).exec("echo nope", undefined, context);

            assert.equal(execResult.ok, false);
            assert.ok(execResult.error instanceof ExecutionError);
            assert.match(execResult.error.message, /not trusted/i);
            assert.equal(countRecordedPids(pidFile), 0, "rule 3 must start no ssh process");
        } finally {
            await app.close();
            unregister();
            runtime.close();
        }
    },
);

test(
    "rule 12: resolveCwd resolves symlinked folders, refuses files, and honors AbortSignal while connecting",
    { skip },
    async () => {
        const dataDir = join(root, "prov-r12");
        const workDir = join(root, "prov-r12-work");
        const realSubdir = join(workDir, "real-folder");
        const linkSubdir = join(workDir, "link-folder");
        const regularFile = join(workDir, "plain.txt");

        mkdirSync(realSubdir, { recursive: true });
        symlinkSync(realSubdir, linkSubdir);
        writeFileSync(regularFile, "not a directory\n");

        const blackhole = await startBlackholeServer();
        const app = await openApp(scriptedModel(), dataDir);
        const { runtime, unregister } = attachFactory(app);

        try {
            await runtime.registry.add({
                id: "box",
                name: "Box",
                host: "127.0.0.1",
                port: fixture!.port,
                user: currentUser,
                identityFile: fixture!.userKeyFile,
            });
            const scanned = await runtime.connections()!.scanHostKey("box");

            await runtime.connections()!.acceptHostKey("box", scanned.lines);

            // Symlinked folder resolves to its real target.
            const resolved = await app.resolveCwd(`ssh://box${linkSubdir}`);

            assert.equal(resolved, `ssh://box${realSubdir}`);

            // Regular file is refused with 400.
            await assert.rejects(
                () => app.resolveCwd(`ssh://box${regularFile}`),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 400 &&
                    /not a folder/i.test(error.message),
            );

            // Abort signal ends resolveCwd promptly while connecting to a blackhole server.
            await runtime.registry.add({
                id: "slow",
                name: "Slow",
                host: "127.0.0.1",
                port: blackhole.port,
                user: currentUser,
                identityFile: fixture!.userKeyFile,
            });
            await runtime.registry.setPlatform("slow", {
                platform: "linux",
                arch: "x64",
                home: "/tmp",
            });
            writeDummyAcceptedKey(runtime.knownHostsFile, "slow");

            const abort = new AbortController();
            const started = Date.now();
            const timer = setTimeout(() => abort.abort(), 150);

            try {
                await assert.rejects(
                    () => app.resolveCwd("ssh://slow/tmp", abort.signal),
                    (error: unknown) =>
                        error instanceof Error &&
                        (error.name === "AbortError" || /abort/i.test(error.message)),
                );
                assert.ok(Date.now() - started < 4000, "aborted resolveCwd should settle quickly");
            } finally {
                clearTimeout(timer);
            }
        } finally {
            await app.close();
            unregister();
            runtime.close();
            await blackhole.close();
        }
    },
);

test(
    "rule 4: changed host key stops machine without retries, keeps known_hosts byte-equal, and recovers after forget+scan+accept",
    { skip },
    async () => {
        const dataDir = join(root, "prov-r4");
        const workDir = join(root, "prov-r4-work");
        const pidFile = join(root, "prov-r4.pids");

        mkdirSync(workDir, { recursive: true });

        const sshWrapper = wrapSsh(join(root, "prov-r4-wrap"), pidFile);
        const app = await openApp(scriptedModel(), dataDir);
        const { runtime, unregister } = attachFactory(app, { ssh: sshWrapper });

        try {
            await runtime.registry.add({
                id: "box",
                name: "Box",
                host: "127.0.0.1",
                port: fixture!.port,
                user: currentUser,
                identityFile: fixture!.userKeyFile,
            });
            const initialScan = await runtime.connections()!.scanHostKey("box");

            await runtime.connections()!.acceptHostKey("box", initialScan.lines);

            const uri = `ssh://box${workDir}`;
            const sessionId = await newSession(app, uri);
            const firstEnv = app.envFor(sessionId);

            let firstOut = "";
            const firstExec = await firstEnv.exec(
                "echo before-rotate",
                {
                    onOutput: (chunk) => {
                        firstOut += chunk;
                    },
                },
                context,
            );

            assert.equal(firstExec.ok, true);
            assert.equal(firstOut, "before-rotate\n");

            const knownHostsBefore = readFileSync(runtime.knownHostsFile);

            // Drop the active ssh link and rotate sshd's host key so the next exec reconnects against the new key.
            for (const pid of liveRecordedPids(pidFile)) {
                process.kill(pid, "SIGKILL");
            }

            await until(
                () => liveRecordedPids(pidFile).length === 0,
                "previous ssh process to exit",
            );
            await fixture!.rotateHostKey();

            // Next exec fails with a reason saying the host key changed.
            const changedExec = await app
                .envFor(sessionId)
                .exec("echo after-rotate", undefined, context);

            assert.equal(changedExec.ok, false);
            assert.ok(changedExec.error instanceof ExecutionError);
            assert.match(changedExec.error.message, /changed/i);

            const unavailable = app.workspaceUnavailable(uri);

            assert.equal(typeof unavailable, "string");
            assert.match(unavailable!, /changed/i);

            // Third exec (both through app.envFor and through the earlier env) starts NO new ssh process.
            const pidCountAfterChanged = countRecordedPids(pidFile);
            const thirdViaApp = await app
                .envFor(sessionId)
                .exec("echo retry-1", undefined, context);
            const thirdViaOldEnv = await firstEnv.exec("echo retry-2", undefined, context);

            assert.equal(thirdViaApp.ok, false);
            assert.match(thirdViaApp.error.message, /changed/i);
            assert.equal(thirdViaOldEnv.ok, false);
            assert.match(thirdViaOldEnv.error.message, /changed/i);
            assert.equal(
                countRecordedPids(pidFile),
                pidCountAfterChanged,
                "rule 4: no new ssh process may start after HostKeyChangedError",
            );

            // App known_hosts is byte-equal before and after rotation/failures.
            assert.equal(Buffer.compare(readFileSync(runtime.knownHostsFile), knownHostsBefore), 0);

            // Forget, re-scan, and accept the new host key -> machine works again.
            await runtime.connections()!.forgetHostKey("box");
            const rotatedScan = await runtime.connections()!.scanHostKey("box");

            await runtime.connections()!.acceptHostKey("box", rotatedScan.lines);

            assert.equal(app.workspaceUnavailable(uri), undefined);

            let recoveredOut = "";
            const recovered = await app.envFor(sessionId).exec(
                "echo recovered",
                {
                    onOutput: (chunk) => {
                        recoveredOut += chunk;
                    },
                },
                context,
            );

            assert.equal(recovered.ok, true);
            assert.equal(recoveredOut, "recovered\n");

            // R2 / rule 4: offering a different key type (ecdsa after ed25519) is also classified
            // as HostKeyChangedError, starts no new ssh process on retry, and refuses acceptHostKey
            // with 409 until forgetHostKey.
            const khBeforeTypeChange = readFileSync(runtime.knownHostsFile);

            for (const pid of liveRecordedPids(pidFile)) {
                process.kill(pid, "SIGKILL");
            }

            await until(
                () => liveRecordedPids(pidFile).length === 0,
                "previous ssh process to exit before key type change",
            );
            await fixture!.rotateHostKey("ecdsa");

            const typeChangedExec = await app
                .envFor(sessionId)
                .exec("echo after-type-change", undefined, context);

            assert.equal(typeChangedExec.ok, false);
            assert.match(typeChangedExec.error.message, /changed/i);

            const pidCountAfterTypeChange = countRecordedPids(pidFile);
            const retryAfterTypeChange = await app
                .envFor(sessionId)
                .exec("echo retry-after-type-change", undefined, context);

            assert.equal(retryAfterTypeChange.ok, false);
            assert.match(retryAfterTypeChange.error.message, /changed/i);
            assert.equal(
                countRecordedPids(pidFile),
                pidCountAfterTypeChange,
                "R2: no new ssh process may start after key-type change",
            );

            const ecdsaScan = await runtime.connections()!.scanHostKey("box");

            assert.equal(
                runtime.connections()!.keyLinesMatchTrusted("box", ecdsaScan.lines),
                false,
            );
            await assert.rejects(
                () => runtime.connections()!.acceptHostKey("box", ecdsaScan.lines),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 409 &&
                    /forget it first/i.test(error.message),
            );
            assert.equal(
                Buffer.compare(readFileSync(runtime.knownHostsFile), khBeforeTypeChange),
                0,
                "R2: known_hosts must remain byte-equal after refused accept",
            );

            await runtime.connections()!.forgetHostKey("box");
            await runtime.connections()!.acceptHostKey("box", ecdsaScan.lines);
            assert.equal(app.workspaceUnavailable(uri), undefined);
        } finally {
            await app.close();
            unregister();
            runtime.close();
        }
    },
);

test(
    "rule 27: env(cwd) is lazy, 10 sessions on closed port fail fast, blackhole fails under 20 s, and app stays responsive",
    { skip, timeout: 40_000 },
    async () => {
        const dataDir = join(root, "prov-r27");
        const closedPort = await allocateClosedLoopbackPort();
        const blackhole = await startBlackholeServer();
        const app = await openApp(scriptedModel(), dataDir);
        const { runtime, unregister } = attachFactory(app);

        try {
            await runtime.registry.add({
                id: "closed",
                name: "Closed Port",
                host: "127.0.0.1",
                port: closedPort,
                user: currentUser,
                identityFile: fixture!.userKeyFile,
            });
            await runtime.registry.setPlatform("closed", {
                platform: "linux",
                arch: "x64",
                home: "/tmp",
            });
            writeDummyAcceptedKey(runtime.knownHostsFile, "closed");

            // env(cwd) returns immediately without connecting.
            const tEnv = Date.now();
            const closedEnv = runtime.provider.env("ssh://closed/tmp");

            assert.ok(Date.now() - tEnv < 100, "env(cwd) must return promptly");
            assert.ok(closedEnv !== undefined);

            // 10 sessions' exec calls on the closed port each fail well under 20 s.
            const tClosed = Date.now();
            const closedResults = await Promise.all(
                Array.from({ length: 10 }, (_, i) =>
                    runtime.provider
                        .env(`ssh://closed/tmp/session-${i}`)
                        .exec("echo hi", undefined, context),
                ),
            );
            const closedElapsed = Date.now() - tClosed;

            for (const res of closedResults) {
                assert.equal(res.ok, false);
            }

            assert.ok(
                closedElapsed < 20_000,
                `10 closed-port execs should fail under 20 s (took ${closedElapsed} ms)`,
            );

            // Blackhole TCP server: ConnectTimeout 15 applies, exec fails under 20 s, app stays responsive meanwhile.
            await runtime.registry.add({
                id: "blackhole",
                name: "Blackhole",
                host: "127.0.0.1",
                port: blackhole.port,
                user: currentUser,
                identityFile: fixture!.userKeyFile,
            });
            await runtime.registry.setPlatform("blackhole", {
                platform: "linux",
                arch: "x64",
                home: "/tmp",
            });
            writeFileSync(
                runtime.knownHostsFile,
                `${readFileSync(runtime.knownHostsFile, "utf8")}${hostKeyAlias("blackhole")} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForUnitTestOnly12345678901234567890\n`,
                { mode: 0o600 },
            );

            const localSession = await newSession(app);
            const tBlackhole = Date.now();
            const blackholePromise = runtime.provider
                .env("ssh://blackhole/tmp")
                .exec("echo unreachable", undefined, context);

            // While blackhole is waiting on ConnectTimeout, the app answers another request right away.
            const tOther = Date.now();

            assert.equal(await app.resolveCwd(work), work);
            await say(app, localSession, "still responsive");
            assert.ok(
                Date.now() - tOther < 5_000,
                "other app requests must not be blocked by a dead SSH machine",
            );

            const blackholeResult = await blackholePromise;
            const blackholeElapsed = Date.now() - tBlackhole;

            assert.equal(blackholeResult.ok, false);
            assert.ok(
                blackholeElapsed < 20_000,
                `blackhole exec must fail under 20 s (took ${blackholeElapsed} ms)`,
            );
        } finally {
            await app.close();
            unregister();
            runtime.close();
            await blackhole.close();
        }
    },
);

test(
    "describe, maySteer, selective rebuild, shutdown, and module reload close ssh processes",
    { skip },
    async () => {
        const dataDir = join(root, "prov-lifecycle");
        const workDir = join(root, "prov-lifecycle-work");
        const pidFile = join(root, "prov-lifecycle.pids");

        mkdirSync(workDir, { recursive: true });

        const sshWrapper = wrapSsh(join(root, "prov-lifecycle-wrap"), pidFile);
        const app = await openApp(scriptedModel(), dataDir);
        const { runtime, unregister } = attachFactory(app, { ssh: sshWrapper });

        try {
            await runtime.registry.add({
                id: "box",
                name: "Linux Box",
                host: "127.0.0.1",
                port: fixture!.port,
                user: currentUser,
                identityFile: fixture!.userKeyFile,
            });
            await runtime.registry.add({
                id: "other",
                name: "Other Box",
                host: "127.0.0.1",
                port: fixture!.port,
                user: currentUser,
                identityFile: fixture!.userKeyFile,
            });
            await runtime.registry.add({
                id: "win",
                name: "Windows Box",
                host: "10.0.0.9",
            });

            // describe before setPlatform: omits platform and never touches the network.
            assert.deepEqual(app.describeWorkspace("ssh://box/srv/app"), {
                displayPath: "/srv/app",
            });
            assert.equal(countRecordedPids(pidFile), 0);

            await runtime.registry.setPlatform("box", {
                platform: "linux",
                arch: "x64",
                home: fixture!.home,
            });
            await runtime.registry.setPlatform("win", {
                platform: "windows",
                arch: "x64",
                home: "C:\\Users\\tanner",
                shell: "powershell",
            });

            assert.deepEqual(app.describeWorkspace("ssh://box/srv/app"), {
                displayPath: "/srv/app",
                platform: "linux",
            });
            assert.deepEqual(app.describeWorkspace("ssh://win/C:/repo"), {
                displayPath: "C:\\repo",
                platform: "win32",
            });

            // maySteer: owner only (rule 14).
            assert.equal(app.maySteerWorkspace("ssh://box/srv/app", owner(app)), true);
            assert.equal(
                app.maySteerWorkspace("ssh://box/srv/app", { id: "g1", role: "guest" }),
                false,
            );
            assert.equal(
                app.maySteerWorkspace("ssh://box/srv/app", { id: "v1", role: "viewer" }),
                false,
            );

            // Accept keys and connect both box and other.
            await runtime
                .connections()!
                .acceptHostKey("box", (await runtime.connections()!.scanHostKey("box")).lines);
            await runtime
                .connections()!
                .acceptHostKey("other", (await runtime.connections()!.scanHostKey("other")).lines);

            assert.equal(
                (
                    await runtime.provider
                        .env(`ssh://box${workDir}`)
                        .exec("echo box", undefined, context)
                ).ok,
                true,
            );
            assert.equal(
                (
                    await runtime.provider
                        .env(`ssh://other${workDir}`)
                        .exec("echo other", undefined, context)
                ).ok,
                true,
            );

            const liveBefore = liveRecordedPids(pidFile);

            assert.equal(liveBefore.length, 2, "both box and other should have live ssh processes");

            // Disabling `other` closes `other`'s ssh process while keeping `box`'s connection alive.
            await runtime.registry.setEnabled("other", false);
            await until(
                () => liveRecordedPids(pidFile).length === 1,
                "disabled machine's ssh process to close while keeping box alive",
                5000,
            );
            assert.equal(app.workspaceUnavailable(`ssh://other${workDir}`) !== undefined, true);
            assert.equal(app.workspaceUnavailable(`ssh://box${workDir}`), undefined);

            // app.close() runs provider.shutdown(), closing box's ssh process too.
            await app.close();
            await until(
                () => liveRecordedPids(pidFile).length === 0,
                "shutdown() to close all remaining ssh processes",
                5000,
            );
            assert.deepEqual(liveRecordedPids(pidFile), []);
        } finally {
            await app.close();
            unregister();
            runtime.close();
        }

        // Live module reload (turn off and on via app.setExtensionEnabled) also closes ssh processes.
        const reloadDataDir = join(root, "prov-reload");
        const reloadApp = await openApp(scriptedModel(), reloadDataDir);

        try {
            const folder = join(reloadDataDir, "x.pocket-remote");
            const reg = new MachineRegistry(folder);

            await reg.add({
                id: "reloadbox",
                name: "Reload Box",
                host: "127.0.0.1",
                port: fixture!.port,
                user: currentUser,
                identityFile: fixture!.userKeyFile,
            });
            // Enable the real module via the app loader.
            await reloadApp.setExtensionEnabled(owner(reloadApp), "remote-machines.ts", true);

            // Seed known_hosts from the fixture host key so the real module can connect.
            const pub = readFileSync(`${fixture!.hostKeyFile}.pub`, "utf8").trim();

            writeFileSync(join(folder, "known_hosts"), `${hostKeyAlias("reloadbox")} ${pub}\n`, {
                mode: 0o600,
            });

            const sessionId = await newSession(reloadApp, `ssh://reloadbox${workDir}`);
            const res = await reloadApp.envFor(sessionId).exec("echo live", undefined, context);

            assert.equal(res.ok, true);

            const marker = join(folder, "ssh_config");

            await until(
                () => findProcessesByMarker(marker).length > 0,
                "loaded module's ssh process to be running",
            );

            // Turn module off -> web.onDispose closes connections because host.closing() is false.
            await reloadApp.setExtensionEnabled(owner(reloadApp), "remote-machines.ts", false);
            await until(
                () => findProcessesByMarker(marker).length === 0,
                "turning off remote-machines.ts to close its ssh processes",
                5000,
            );

            // Turn module back on -> works again cleanly.
            await reloadApp.setExtensionEnabled(owner(reloadApp), "remote-machines.ts", true);
            const afterReload = await reloadApp
                .envFor(sessionId)
                .exec("echo after-reload", undefined, context);

            assert.equal(afterReload.ok, true);
        } finally {
            await reloadApp.close();
        }
    },
);

test("rule 17: enabling remote-machines.ts registers only remote_mcp (no machine/key/MCP-config admin tools) and tool_search finds none for machine/ssh/host key", async () => {
    const dataDir = join(root, "prov-r17");
    const toolResults: string[] = [];
    let queryIndex = 0;
    const queries = ["machine", "ssh", "host key"];
    const model = scriptedModel((request) => {
        const { role } = lastText(request as never);
        const last = (
            request.messages as { role: string; content?: { type: string; text?: string }[] }[]
        ).findLast((m) => m.role !== "system");

        if (last?.role === "toolResult") {
            toolResults.push(JSON.stringify(last.content));
        }

        if (role === "user" && queryIndex < queries.length) {
            const query = queries[queryIndex++]!;

            return fauxAssistantMessage([fauxToolCall("tool_search", { query })], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage([fauxText("done")]);
    });

    const app = await openApp(model, dataDir);

    try {
        await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);

        const allModules = (await app.extensions(owner(app))).modules;
        const listed = allModules.find((mod) => mod.file === "remote-machines.ts");

        assert.ok(listed !== undefined, "remote-machines.ts should appear in app.extensions");
        assert.equal(listed.enabled, true);
        assert.deepEqual(
            listed.extensions.flatMap((ext) => ext.tools),
            ["remote_mcp"],
        );

        for (const mod of allModules) {
            for (const ext of mod.extensions) {
                for (const toolName of ext.tools) {
                    assert.doesNotMatch(toolName, /machine|ssh|host.?key/i);
                }
            }
        }

        const id = await newSession(app);

        await app.commands.configure(id, owner(app), {
            model: { provider: "faux", modelId: "faux-native" },
            thinkingLevel: "off",
        });

        const agent = await (await app.conversation(id)).agent(context);

        for (const tool of [...agent.tools, ...agent.deferred]) {
            assert.doesNotMatch(tool.name, /machine|ssh|host.?key/i);
            assert.doesNotMatch(
                tool.description ?? "",
                /\b(add|remove|edit)\s+(a\s+)?(remote\s+)?machine\b|\baccept\s+(a\s+)?host\s+key\b/i,
            );
        }

        for (const query of queries) {
            await say(app, id, `search for ${query}`);
        }

        assert.equal(toolResults.length, queries.length);

        for (const text of toolResults) {
            assert.doesNotMatch(text, /remote-machines|add_machine|accept_host_key|ssh_machine/i);
        }
    } finally {
        await app.close();
    }
});

test("F1 (rule 23) and F2 (rules 20, 24): resolveCwd refuses hostile remote paths without echoing and cleans remote error text", async () => {
    const dataDir = join(root, "prov-f1-f2");
    const app = await openApp(scriptedModel(), dataDir);
    let nextCanonical: ResultLike = { ok: true, value: "/srv/real" };
    let nextKind: "directory" | "file" = "directory";

    type ResultLike = { ok: true; value: string } | { ok: false; error: FileError };

    const fakeEnv = {
        id: "fake",
        cwd: "/",
        canonicalPath: async () =>
            nextCanonical.ok ? ok(nextCanonical.value) : err(nextCanonical.error),
        fileInfo: async (path: string) =>
            ok({ name: "dir", path, kind: nextKind, size: 0, mtimeMs: 0 }),
        cleanup: async () => {},
    } as unknown as ExecutionEnv;

    const runtime = createRemoteMachinesRuntime(
        {
            dataDir: app.dataDir,
            redactHidden: (text, id) => app.hidden.replace(text, id),
        },
        { envOverride: () => fakeEnv },
    );
    const unregister = app.registerWorkspaceProvider("ssh", runtime.provider);

    try {
        await runtime.registry.add({ id: "box", name: "Box", host: "10.0.0.1" });
        await runtime.registry.setPlatform("box", {
            platform: "linux",
            arch: "x64",
            home: "/home/dev",
        });
        writeDummyAcceptedKey(runtime.knownHostsFile, "box");
        runtime.invalidateKnownHosts();

        // F1: hostile realpath values are rejected with 400 and never echoed.
        for (const hostile of [
            "gondolin://x/y",
            "ssh://other/x",
            "relative/path",
            "",
            "/tmp/a\nb",
            "C:\\repo",
            `/${"a".repeat(5000)}`,
        ]) {
            nextCanonical = { ok: true, value: hostile };
            await assert.rejects(
                () => app.resolveCwd("ssh://box/srv/app"),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 400 &&
                    error.message === INVALID_REMOTE_PATH_MESSAGE &&
                    (hostile === "" || !error.message.includes(hostile)),
                `hostile realpath ${JSON.stringify(hostile)} must be refused without echoing`,
            );
        }

        // Windows drive realpath IS accepted when machine's stored platform is win32.
        await runtime.registry.add({ id: "win", name: "Win", host: "10.0.0.2" });
        await runtime.registry.setPlatform("win", {
            platform: "win32",
            arch: "x64",
            home: "C:\\Users\\dev",
        });
        writeFileSync(
            runtime.knownHostsFile,
            `${readFileSync(runtime.knownHostsFile, "utf8")}${hostKeyAlias("win")} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForUnitTestOnly12345678901234567890\n`,
            { mode: 0o600 },
        );
        runtime.invalidateKnownHosts();
        nextCanonical = { ok: true, value: "C:\\repo" };
        nextKind = "directory";
        assert.equal(await app.resolveCwd("ssh://win/C:/repo"), "ssh://win/C:/repo");

        // F2: remote error text is redacted, stripped of escape/control chars, and capped at 2,000 chars.
        const removeHidden = app.hidden.add({
            value: "SUPER_SECRET_TOKEN_XYZ",
            label: "secret token",
        });

        try {
            nextCanonical = {
                ok: false,
                error: new FileError(
                    "unknown",
                    `\x1b[31mFAIL\x1b[0m \x1b]0;title\x07leak=SUPER_SECRET_TOKEN_XYZ ${"z".repeat(2500)}`,
                ),
            };
            await assert.rejects(
                () => app.resolveCwd("ssh://box/srv/app"),
                (error: unknown) => {
                    assert.ok(error instanceof HttpError);
                    assert.equal(error.status, 400);
                    assert.ok(!error.message.includes("SUPER_SECRET_TOKEN_XYZ"));
                    assert.ok(error.message.includes("[secret token]"));
                    assert.ok(!error.message.includes("\x1b"));
                    assert.ok(!error.message.includes("\x07"));
                    assert.ok(error.message.length <= 2000);

                    return true;
                },
            );
        } finally {
            removeHidden();
        }
    } finally {
        await app.close();
        unregister();
        runtime.close();
    }
});

test("F3: KnownHostsCache avoids re-reading unchanged known_hosts on hot-path lookups", () => {
    const file = join(root, "kh-cache-test");

    writeFileSync(
        file,
        "pocket-box ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForUnitTestOnly12345678901234567890\n",
        { mode: 0o600 },
    );

    const cache = new KnownHostsCache(file);

    assert.equal(cache.has("pocket-box"), true);
    assert.equal(cache.reads, 1);

    for (let i = 0; i < 20; i += 1) {
        assert.equal(cache.has("pocket-box"), true);
        assert.equal(cache.has("pocket-other"), false);
    }

    assert.equal(cache.reads, 1, "hot-path checks must reuse the cached known_hosts parse");

    cache.refresh();
    assert.equal(cache.reads, 2, "refresh() forces an immediate re-read");
});
