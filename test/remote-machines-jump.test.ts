import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ExecutionError } from "@earendil-works/pi-durable/env";
import {
    HostKeyChangedError,
    HostKeyUnknownError,
    MachineConnections,
    SshError,
} from "../src/server/extensions/remote-machines/connections.ts";
import { type SshdFixture, startSshdOrSkip, wrapSsh } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-pocket-jump-")));
const currentUser = userInfo().username;

const jumpStart = await startSshdOrSkip({
    baseDir: tempRoot,
    logLevel: "DEBUG1",
    keyOptions: "restrict,port-forwarding",
});
let destStart: { fixture?: SshdFixture; skip?: string } = { skip: jumpStart.skip };

if (jumpStart.skip === undefined) {
    destStart = await startSshdOrSkip({ baseDir: tempRoot, logLevel: "VERBOSE" });
}

const skip = jumpStart.skip ?? destStart.skip;
const jumpSshd = jumpStart.fixture;
const destSshd = destStart.fixture;

after(async () => {
    await destSshd?.stop();
    await jumpSshd?.stop();
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function execStdout(
    env: ReturnType<MachineConnections["env"]>,
    command: string,
): Promise<{ ok: true; exitCode: number; stdout: string } | { ok: false; error: ExecutionError }> {
    let stdout = "";
    const result = await env.exec(
        command,
        {
            onOutput: (text, _ctx, info) => {
                if (info.stream === "stdout") {
                    stdout += text;
                }
            },
        },
        BACKGROUND_CONTEXT,
    );

    if (!result.ok) {
        return { ok: false, error: result.error };
    }

    return { ok: true, exitCode: result.value.exitCode, stdout };
}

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

test(
    "S1 + S5: destination behind a registered jump connects, scans through jump, and ClearAllForwardings yes does not break -W",
    { skip },
    async () => {
        const dir = join(tempRoot, "s1");
        const workDir = join(dir, "work");
        const configFile = join(dir, "ssh_config");
        const knownHostsFile = join(dir, "known_hosts");

        mkdirSync(workDir, { recursive: true });

        const connections = new MachineConnections({
            configFile,
            knownHostsFile,
            machines: [
                {
                    id: "jump",
                    host: "127.0.0.1",
                    port: jumpSshd!.port,
                    user: currentUser,
                    identityFile: jumpSshd!.userKeyFile,
                },
                {
                    id: "dest",
                    host: "127.0.0.1",
                    port: destSshd!.port,
                    user: currentUser,
                    identityFile: destSshd!.userKeyFile,
                    proxyJump: "jump",
                },
            ],
        });

        try {
            // S5: ClearAllForwardings yes is active on the jump host and does not interfere with
            // OpenSSH's `-W` stdio forward used by ProxyJump.
            const jumpG = spawnSync("ssh", ["-F", configFile, "-G", "jump"], {
                encoding: "utf8",
            });

            assert.strictEqual(jumpG.status, 0);
            assert.match(jumpG.stdout, /^clearallforwardings yes$/m);

            const jumpScan = await connections.scanHostKey("jump");

            assert.ok(jumpScan.lines.length > 0);
            await connections.acceptHostKey("jump", jumpScan.lines);
            assert.strictEqual((await connections.detectPlatform("jump")).home, jumpSshd!.home);

            const jumpLogBefore = jumpSshd!.log().length;
            const destScan = await connections.scanHostKey("dest");

            assert.ok(destScan.lines.length > 0);
            await connections.acceptHostKey("dest", destScan.lines);

            // Assert isolated HOME before any daemon deployment happens on dest.
            assert.strictEqual((await connections.detectPlatform("dest")).home, destSshd!.home);

            const res = await execStdout(
                connections.env("dest", workDir),
                'printf "OK HOME=%s\\n" "$HOME"',
            );

            assert.strictEqual(res.ok, true);
            assert.strictEqual(res.exitCode, 0);
            assert.strictEqual(res.stdout, `OK HOME=${destSshd!.home}\n`);

            const jumpLogDelta = jumpSshd!.log().slice(jumpLogBefore);

            assert.ok(
                jumpLogDelta.includes(String(destSshd!.port)),
                `Expected jump sshd log to mention forwarded destination port ${destSshd!.port}`,
            );
        } finally {
            connections.close();
        }
    },
);

test(
    "S2: unknown jump key fails closed naming the jump hop without starting any ssh process",
    { skip },
    async () => {
        const dir = join(tempRoot, "s2");
        const workDir = join(dir, "work");
        const configFile = join(dir, "ssh_config");
        const knownHostsFile = join(dir, "known_hosts");
        const pidFile = join(dir, "ssh.pids");

        mkdirSync(workDir, { recursive: true });

        const sshWrapper = wrapSsh(dir, pidFile);
        const connections = new MachineConnections({
            configFile,
            knownHostsFile,
            ssh: sshWrapper,
            machines: [
                {
                    id: "bastion",
                    host: "127.0.0.1",
                    port: jumpSshd!.port,
                    user: currentUser,
                    identityFile: jumpSshd!.userKeyFile,
                },
                {
                    id: "target",
                    host: "127.0.0.1",
                    port: destSshd!.port,
                    user: currentUser,
                    identityFile: destSshd!.userKeyFile,
                    proxyJump: "bastion",
                },
            ],
        });

        try {
            await assert.rejects(
                () => connections.scanHostKey("target"),
                (error: unknown) =>
                    error instanceof HostKeyUnknownError && error.message.includes("bastion"),
            );
            await assert.rejects(
                () => connections.detectPlatform("target"),
                (error: unknown) =>
                    error instanceof HostKeyUnknownError && error.message.includes("bastion"),
            );

            const execResult = await connections
                .env("target", workDir)
                .exec("echo should-not-run", undefined, BACKGROUND_CONTEXT);

            assert.strictEqual(execResult.ok, false);
            assert.ok(execResult.error instanceof ExecutionError);
            assert.match(execResult.error.message, /bastion/);
            assert.ok(connections.lastHostKeyError("target") instanceof HostKeyUnknownError);
            assert.strictEqual(countRecordedPids(pidFile), 0);
        } finally {
            connections.close();
        }
    },
);

test(
    "S3: changed jump host key fails closed naming the jump hop and writes nothing to known_hosts",
    { skip },
    async () => {
        const dir = join(tempRoot, "s3");
        const workDir = join(dir, "work");
        const configFile = join(dir, "ssh_config");
        const knownHostsFile = join(dir, "known_hosts");

        mkdirSync(workDir, { recursive: true });

        const connections = new MachineConnections({
            configFile,
            knownHostsFile,
            machines: [
                {
                    id: "jump-rot",
                    host: "127.0.0.1",
                    port: jumpSshd!.port,
                    user: currentUser,
                    identityFile: jumpSshd!.userKeyFile,
                },
                {
                    id: "dest-rot",
                    host: "127.0.0.1",
                    port: destSshd!.port,
                    user: currentUser,
                    identityFile: destSshd!.userKeyFile,
                    proxyJump: "jump-rot",
                },
            ],
        });

        const userKnownHosts = join(homedir(), ".ssh", "known_hosts");
        let userStatBefore: { size: number; mtimeMs: number } | undefined;

        try {
            const st = statSync(userKnownHosts);

            userStatBefore = { size: st.size, mtimeMs: st.mtimeMs };
        } catch {
            // ~/.ssh/known_hosts does not exist on this machine.
        }

        try {
            await connections.acceptHostKey(
                "jump-rot",
                (await connections.scanHostKey("jump-rot")).lines,
            );
            await connections.acceptHostKey(
                "dest-rot",
                (await connections.scanHostKey("dest-rot")).lines,
            );
            assert.strictEqual((await connections.detectPlatform("dest-rot")).home, destSshd!.home);

            const appKnownHostsBefore = readFileSync(knownHostsFile);

            await jumpSshd!.rotateHostKey();

            await assert.rejects(
                () => connections.scanHostKey("dest-rot"),
                (error: unknown) =>
                    error instanceof HostKeyChangedError && error.message.includes("jump-rot"),
            );
            await assert.rejects(
                () => connections.detectPlatform("dest-rot"),
                (error: unknown) =>
                    error instanceof HostKeyChangedError && error.message.includes("jump-rot"),
            );

            const execResult = await connections
                .env("dest-rot", workDir)
                .exec("echo should-not-run", undefined, BACKGROUND_CONTEXT);

            assert.strictEqual(execResult.ok, false);
            // SPIKE-FINDING: lazy Connection flattens HostKeyChangedError into
            // ExecutionError(code: "spawn_error"), while MachineConnections.lastHostKeyError()
            // preserves the typed HostKeyChangedError naming the jump hop.
            assert.ok(execResult.error instanceof ExecutionError);
            assert.strictEqual(execResult.error.code, "spawn_error");
            assert.match(execResult.error.message, /jump-rot/);
            assert.match(execResult.error.message, /changed/i);

            const recorded = connections.lastHostKeyError("dest-rot");

            assert.ok(recorded instanceof HostKeyChangedError);
            assert.match(recorded.message, /jump-rot/);

            assert.strictEqual(
                Buffer.compare(readFileSync(knownHostsFile), appKnownHostsBefore),
                0,
            );

            if (userStatBefore !== undefined) {
                const stAfter = statSync(userKnownHosts);

                assert.strictEqual(stAfter.size, userStatBefore.size);
                assert.strictEqual(stAfter.mtimeMs, userStatBefore.mtimeMs);
            }
        } finally {
            connections.close();
        }
    },
);

test(
    "N2: closed destination port behind a trusted jump fails with SshError and starts no extra jump probe",
    { skip },
    async () => {
        const dir = join(tempRoot, "n2");
        const configFile = join(dir, "ssh_config");
        const knownHostsFile = join(dir, "known_hosts");
        const pidFile = join(dir, "ssh.pids");
        const closedPort = await allocateClosedLoopbackPort();
        const sshWrapper = wrapSsh(dir, pidFile);
        const connections = new MachineConnections({
            configFile,
            knownHostsFile,
            ssh: sshWrapper,
            machines: [
                {
                    id: "jump",
                    host: "127.0.0.1",
                    port: jumpSshd!.port,
                    user: currentUser,
                    identityFile: jumpSshd!.userKeyFile,
                },
                {
                    id: "closed-dest",
                    host: "127.0.0.1",
                    port: closedPort,
                    user: currentUser,
                    identityFile: destSshd!.userKeyFile,
                    proxyJump: "jump",
                },
            ],
        });

        try {
            await connections.acceptHostKey("jump", (await connections.scanHostKey("jump")).lines);

            const beforeCount = countRecordedPids(pidFile);

            await assert.rejects(() => connections.detectPlatform("closed-dest"), SshError);

            // pi-env's detectPlatform() runs POSIX_PROBE (1) and on SshError falls back to
            // WINDOWS_PROBE (2). No extra #diagnoseJumpFailure probe of "jump" should run (which
            // would add at least 1 more ssh process).
            assert.strictEqual(countRecordedPids(pidFile) - beforeCount, 2);
        } finally {
            connections.close();
        }
    },
);

test(
    "S6: no agent forwarding to jump or destination, and no SSH_ASKPASS prompt on passphrase-protected key",
    { skip },
    async () => {
        const dir = join(tempRoot, "s6");
        const workDir = join(dir, "work");
        const configFile = join(dir, "ssh_config");
        const knownHostsFile = join(dir, "known_hosts");
        const agentSocket = join(dir, "agent.sock");

        mkdirSync(workDir, { recursive: true });

        // Part A: throwaway ssh-agent running with keys loaded; verify agent is never forwarded.
        const agent = spawn("ssh-agent", ["-D", "-a", agentSocket], {
            stdio: ["ignore", "pipe", "pipe"],
        });
        const agentExit = new Promise<void>((resolve) => {
            agent.once("exit", () => resolve());
        });

        try {
            const deadline = Date.now() + 5000;

            while (!existsSync(agentSocket) && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 25));
            }

            assert.ok(existsSync(agentSocket), "throwaway ssh-agent socket created");

            const add = spawnSync("ssh-add", [jumpSshd!.userKeyFile, destSshd!.userKeyFile], {
                encoding: "utf8",
                env: { ...process.env, SSH_AUTH_SOCK: agentSocket },
            });

            assert.strictEqual(add.status, 0, `ssh-add failed: ${add.stderr}`);

            process.env.SSH_AUTH_SOCK = agentSocket;

            const connections = new MachineConnections({
                configFile,
                knownHostsFile,
                machines: [
                    {
                        id: "jump",
                        host: "127.0.0.1",
                        port: jumpSshd!.port,
                        user: currentUser,
                        identityFile: jumpSshd!.userKeyFile,
                    },
                    {
                        id: "dest",
                        host: "127.0.0.1",
                        port: destSshd!.port,
                        user: currentUser,
                        identityFile: destSshd!.userKeyFile,
                        proxyJump: "jump",
                    },
                ],
            });

            try {
                await connections.acceptHostKey(
                    "jump",
                    (await connections.scanHostKey("jump")).lines,
                );
                await connections.acceptHostKey(
                    "dest",
                    (await connections.scanHostKey("dest")).lines,
                );
                assert.strictEqual((await connections.detectPlatform("jump")).home, jumpSshd!.home);
                assert.strictEqual((await connections.detectPlatform("dest")).home, destSshd!.home);

                const jumpLogBefore = jumpSshd!.log().length;
                const onJump = await execStdout(
                    connections.env("jump", workDir),
                    'printf "%s\\n" "${SSH_AUTH_SOCK:-none}"',
                );
                const onDest = await execStdout(
                    connections.env("dest", workDir),
                    'printf "%s\\n" "${SSH_AUTH_SOCK:-none}"',
                );

                assert.strictEqual(onJump.ok, true);
                assert.strictEqual(onJump.stdout, "none\n");
                assert.strictEqual(onDest.ok, true);
                assert.strictEqual(onDest.stdout, "none\n");

                const jumpLogDelta = jumpSshd!.log().slice(jumpLogBefore);

                assert.doesNotMatch(jumpLogDelta, /auth-agent-req/i);
            } finally {
                connections.close();
            }
        } finally {
            delete process.env.SSH_AUTH_SOCK;
            agent.kill("SIGTERM");
            await agentExit;
        }

        // Part B: passphrase-protected identity file with SSH_ASKPASS + SSH_ASKPASS_REQUIRE=force
        // must fail quickly without invoking SSH_ASKPASS.
        const lockedKey = join(dir, "locked_key");
        const keygen = spawnSync(
            "ssh-keygen",
            ["-t", "ed25519", "-N", "test-passphrase-123", "-f", lockedKey, "-q"],
            { encoding: "utf8" },
        );

        assert.strictEqual(keygen.status, 0, keygen.stderr);

        const askpassMarker = join(dir, "askpass-ran");
        const askpassScript = join(dir, "askpass.sh");

        writeFileSync(
            askpassScript,
            `#!/bin/sh\ntouch ${JSON.stringify(askpassMarker)}\necho test-passphrase-123\n`,
            { mode: 0o700 },
        );
        chmodSync(askpassScript, 0o700);

        const lockedConfig = join(dir, "locked_ssh_config");
        const lockedConnections = new MachineConnections({
            configFile: lockedConfig,
            knownHostsFile,
            machines: [
                {
                    id: "jump",
                    host: "127.0.0.1",
                    port: jumpSshd!.port,
                    user: currentUser,
                    identityFile: lockedKey,
                },
            ],
        });

        const prevAskpass = process.env.SSH_ASKPASS;
        const prevRequire = process.env.SSH_ASKPASS_REQUIRE;
        const prevDisplay = process.env.DISPLAY;

        process.env.SSH_ASKPASS = askpassScript;
        process.env.SSH_ASKPASS_REQUIRE = "force";
        process.env.DISPLAY = ":0";

        try {
            const started = performance.now();

            await assert.rejects(() => lockedConnections.detectPlatform("jump"), SshError);

            const elapsedMs = performance.now() - started;

            assert.ok(elapsedMs < 20_000, `Expected failure within 20s, took ${elapsedMs}ms`);
            assert.strictEqual(existsSync(askpassMarker), false);
        } finally {
            lockedConnections.close();

            if (prevAskpass === undefined) {
                delete process.env.SSH_ASKPASS;
            } else {
                process.env.SSH_ASKPASS = prevAskpass;
            }

            if (prevRequire === undefined) {
                delete process.env.SSH_ASKPASS_REQUIRE;
            } else {
                process.env.SSH_ASKPASS_REQUIRE = prevRequire;
            }

            if (prevDisplay === undefined) {
                delete process.env.DISPLAY;
            } else {
                process.env.DISPLAY = prevDisplay;
            }
        }
    },
);

test(
    "S7 (real): unsafe config path allows direct managed machine, refuses ProxyJump and My SSH config without spawning ssh",
    { skip },
    async () => {
        const spaceDir = join(tempRoot, "folder with space");
        const workDir = join(tempRoot, "s7-work");
        const wrapperDir = join(tempRoot, "s7-wrap");
        const configFile = join(spaceDir, "ssh_config");
        const knownHostsFile = join(spaceDir, "known_hosts");
        const pidFile = join(wrapperDir, "ssh.pids");

        mkdirSync(spaceDir, { recursive: true });
        mkdirSync(workDir, { recursive: true });

        const sshWrapper = wrapSsh(wrapperDir, pidFile);
        const connections = new MachineConnections({
            configFile,
            knownHostsFile,
            ssh: sshWrapper,
            machines: [
                {
                    id: "direct",
                    host: "127.0.0.1",
                    port: destSshd!.port,
                    user: currentUser,
                    identityFile: destSshd!.userKeyFile,
                },
                {
                    id: "via-jump",
                    host: "127.0.0.1",
                    port: destSshd!.port,
                    user: currentUser,
                    identityFile: destSshd!.userKeyFile,
                    proxyJump: "direct",
                },
                {
                    mode: "user-config",
                    id: "my-cfg",
                },
            ],
        });

        try {
            // Direct managed machine works even with a space in the -F config path.
            await connections.acceptHostKey(
                "direct",
                (await connections.scanHostKey("direct")).lines,
            );
            assert.strictEqual((await connections.detectPlatform("direct")).home, destSshd!.home);

            const directRes = await execStdout(
                connections.env("direct", workDir),
                "echo direct-ok",
            );

            assert.strictEqual(directRes.ok, true);
            assert.strictEqual(directRes.stdout, "direct-ok\n");

            const pidsBeforeRefusals = countRecordedPids(pidFile);

            // ProxyJump machine is refused before starting any ssh process.
            assert.throws(() => connections.env("via-jump", workDir), /ProxyJump/);
            await assert.rejects(() => connections.scanHostKey("via-jump"), /ProxyJump/);
            await assert.rejects(() => connections.detectPlatform("via-jump"), /ProxyJump/);

            // "My SSH config" machine is refused before starting any ssh process.
            assert.throws(() => connections.env("my-cfg", workDir), /My SSH config/);
            await assert.rejects(() => connections.scanHostKey("my-cfg"), /My SSH config/);
            await assert.rejects(() => connections.detectPlatform("my-cfg"), /My SSH config/);

            assert.strictEqual(countRecordedPids(pidFile), pidsBeforeRefusals);
        } finally {
            connections.close();
        }
    },
);

test(
    "KnownHostsCommand none blocks an included user ssh_config KnownHostsCommand from trusting a host key",
    { skip },
    async () => {
        const dir = join(tempRoot, "kh-cmd");
        const pubLine = readFileSync(`${destSshd!.hostKeyFile}.pub`, "utf8").trim();
        const khCmd = join(dir, "kh-cmd.sh");
        const userConfigFile = join(dir, "user_config");
        const generatedFile = join(dir, "generated_user_config");
        const emptyKnownHosts = join(dir, "empty_known_hosts");

        mkdirSync(dir, { recursive: true });
        writeFileSync(khCmd, `#!/bin/sh\nprintf "pocket-box %s\\n" ${JSON.stringify(pubLine)}\n`, {
            mode: 0o700,
        });
        chmodSync(khCmd, 0o700);
        writeFileSync(emptyKnownHosts, "", { mode: 0o600 });
        writeFileSync(
            userConfigFile,
            [
                "Host box",
                "    HostName 127.0.0.1",
                `    Port ${destSshd!.port}`,
                `    User ${currentUser}`,
                `    IdentityFile "${destSshd!.userKeyFile}"`,
                "    IdentitiesOnly yes",
                `    KnownHostsCommand ${khCmd}`,
                "",
            ].join("\n"),
            { mode: 0o600 },
        );

        const connections = new MachineConnections({
            configFile: join(dir, "managed_config"),
            userModeConfigFile: generatedFile,
            userConfigFile,
            knownHostsFile: emptyKnownHosts,
            machines: [{ mode: "user-config", id: "box" }],
        });

        try {
            await assert.rejects(() => connections.detectPlatform("box"), HostKeyUnknownError);
        } finally {
            connections.close();
        }
    },
);

test(
    "B3: NoHostAuthenticationForLocalhost no overrides included user config on 127.0.0.1",
    { skip },
    async () => {
        const dir = join(tempRoot, "b3-nohostauth");
        const userConfigFile = join(dir, "user_config");
        const generatedFile = join(dir, "generated_user_config");
        const emptyKnownHosts = join(dir, "empty_known_hosts");

        mkdirSync(dir, { recursive: true });
        writeFileSync(emptyKnownHosts, "", { mode: 0o600 });
        writeFileSync(
            userConfigFile,
            [
                "Host localbox",
                "    HostName 127.0.0.1",
                `    Port ${destSshd!.port}`,
                `    User ${currentUser}`,
                `    IdentityFile "${destSshd!.userKeyFile}"`,
                "    IdentitiesOnly yes",
                "    NoHostAuthenticationForLocalhost yes",
                "",
            ].join("\n"),
            { mode: 0o600 },
        );

        const connections = new MachineConnections({
            configFile: join(dir, "managed_config"),
            userModeConfigFile: generatedFile,
            userConfigFile,
            knownHostsFile: emptyKnownHosts,
            machines: [{ mode: "user-config", id: "localbox" }],
        });

        try {
            // 1. MachineConnections ("My SSH config" mode) fails closed with HostKeyUnknownError.
            await assert.rejects(() => connections.detectPlatform("localbox"), HostKeyUnknownError);

            // 2. Even without HostKeyAlias (the situation on a user-defined loopback ProxyJump hop),
            // NoHostAuthenticationForLocalhost no forces host-key failure on 127.0.0.1.
            const rawJumpStyle = spawnSync(
                "ssh",
                [
                    "-F",
                    generatedFile,
                    "-T",
                    "-a",
                    "-x",
                    "-o",
                    `UserKnownHostsFile="${emptyKnownHosts}"`,
                    "-o",
                    "GlobalKnownHostsFile=none",
                    "-o",
                    "HashKnownHosts=no",
                    "--",
                    "localbox",
                    "echo SHOULD_NOT_CONNECT",
                ],
                { encoding: "utf8" },
            );

            assert.strictEqual(rawJumpStyle.status, 255);
            assert.strictEqual(rawJumpStyle.stdout, "");
            assert.match(rawJumpStyle.stderr, /Host key verification failed/);
        } finally {
            connections.close();
        }
    },
);
