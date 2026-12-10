import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ExecutionError } from "@earendil-works/pi-durable/env";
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
import {
    HostKeyUnknownError,
    isConnectionLost,
    MachineConnections,
} from "../src/server/extensions/remote-machines/connections.ts";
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

function sshProvider(connections: MachineConnections, id: string) {
    const prefix = `ssh://${id}`;

    return {
        isolated: true,
        env(cwd: string) {
            const remotePath = cwd.startsWith(prefix) ? cwd.slice(prefix.length) : cwd;

            return connections.env(id, remotePath || "/");
        },
        resolveCwd: async (cwd: string) => cwd,
    };
}

function makeConnections(
    dirName: string,
    options: { knownHostsFile?: string; ssh?: string } = {},
): MachineConnections {
    const sshd = fixture!;
    const dir = join(root, dirName);

    return new MachineConnections({
        configFile: join(dir, "ssh_config"),
        knownHostsFile: options.knownHostsFile ?? join(dir, "known_hosts"),
        ...(options.ssh === undefined ? {} : { ssh: options.ssh }),
        machines: [
            {
                id: "box",
                host: "127.0.0.1",
                port: sshd.port,
                user: currentUser,
                identityFile: sshd.userKeyFile,
            },
        ],
    });
}

test(
    "T1: write, read, edit, bash, and ! command run on remote sshd with isolated HOME",
    { skip },
    async () => {
        const sshd = fixture!;
        const workDir = join(root, "t1-work");

        mkdirSync(workDir, { recursive: true });

        const connections = makeConnections("t1-cfg");

        try {
            assert.strictEqual(connections.remote("box"), undefined);

            const scanned = await connections.scanHostKey("box");

            assert.ok(scanned.lines.length > 0);
            assert.ok(scanned.fingerprints.length > 0);
            await connections.acceptHostKey("box", scanned.lines);

            // Assert session HOME is the temporary fixture home before deploying the daemon.
            const detected = await connections.detectPlatform("box");

            assert.strictEqual(detected.home, sshd.home);

            let step = 0;
            const seenToolResults: string[] = [];
            const model = scriptedModel((request) => {
                const { messages } = request as {
                    messages: { role: string; content: unknown }[];
                };
                const last = messages.at(-1);

                if (last?.role === "toolResult") {
                    seenToolResults.push(JSON.stringify(last.content));
                }

                step += 1;

                if (step === 1) {
                    return fauxAssistantMessage(
                        [fauxToolCall("write", { path: "hello.txt", content: "hello remote\n" })],
                        { stopReason: "toolUse" },
                    );
                }

                if (step === 2) {
                    return fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" })], {
                        stopReason: "toolUse",
                    });
                }

                if (step === 3) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("edit", {
                                path: "hello.txt",
                                edits: [{ oldText: "hello remote", newText: "edited remote" }],
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                if (step === 4) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("bash", {
                                command: 'cat hello.txt && printf "HOME=%s\\n" "$HOME"',
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                return fauxAssistantMessage([fauxText("all done")]);
            });

            const app = await openApp(model, join(root, "data-t1"));
            const remove = app.registerWorkspaceProvider("ssh", sshProvider(connections, "box"));

            try {
                const uri = `ssh://box${workDir}`;
                const id = await newSession(app, uri);

                await say(app, id, "run all tools");

                assert.strictEqual(
                    readFileSync(join(workDir, "hello.txt"), "utf8"),
                    "edited remote\n",
                );
                assert.ok(
                    seenToolResults.some((text) => text.includes("hello remote")),
                    "read tool saw initial file content",
                );
                assert.ok(
                    seenToolResults.some(
                        (text) =>
                            text.includes("edited remote") && text.includes(`HOME=${sshd.home}`),
                    ),
                    "bash tool saw edited content and fixture HOME",
                );

                // Run a `!` shell command as the owner.
                await app.shell.start(id, owner(app), {
                    command: 'cat hello.txt && printf "BANG_HOME=%s\\n" "$HOME"',
                });
                await until(
                    async () =>
                        (await modelTexts(app, id)).some((text) =>
                            text.includes(`BANG_HOME=${sshd.home}`),
                        ),
                    "the ! command result",
                );

                const texts = (await modelTexts(app, id)).join("\n");

                assert.ok(texts.includes("edited remote"));
                assert.ok(texts.includes(`BANG_HOME=${sshd.home}`));

                // Verify the daemon binary was deployed inside the fixture home, not the real home.
                const toolsDir = join(sshd.home, ".pi", "mobile", "tools");
                const deployed = readdirSync(toolsDir).filter((name) => name.startsWith("pi-env-"));

                assert.ok(deployed.length > 0, `Expected pi-env-* binary in ${toolsDir}`);
                assert.strictEqual(connections.remote("box")?.home, sshd.home);
            } finally {
                remove();
                await app.close();
            }
        } finally {
            connections.close();
        }
    },
);

test("T1b: untrusted host key fails closed before any command runs", { skip }, async () => {
    const workDir = join(root, "t1b-work");
    const markerFile = join(workDir, "must-not-exist");

    mkdirSync(workDir, { recursive: true });

    const connections = makeConnections("t1b-cfg");

    try {
        // Direct detectPlatform() rejects with HostKeyUnknownError.
        await assert.rejects(() => connections.detectPlatform("box"), HostKeyUnknownError);

        // Through a lazy Connection + RemoteExecutionEnv, inspect both the ExecutionError and
        // MachineConnections.lastHostKeyError().
        const directEnv = connections.env("box", workDir);
        const directResult = await directEnv.exec(
            `touch ${JSON.stringify(markerFile)}`,
            undefined,
            context,
        );

        assert.strictEqual(directResult.ok, false);
        assert.strictEqual(existsSync(markerFile), false);
        // SPIKE-FINDING: lazy Connection still flattens HostKeyUnknownError into
        // ExecutionError(code: "spawn_error") on exec, while MachineConnections.lastHostKeyError()
        // preserves the typed HostKeyUnknownError class for M1.
        assert.ok(directResult.error instanceof ExecutionError);
        assert.strictEqual(directResult.error.code, "spawn_error");
        assert.match(directResult.error.message, /not trusted/i);

        const recorded = connections.lastHostKeyError("box");

        assert.ok(recorded instanceof HostKeyUnknownError);
        assert.match(recorded.message, /not trusted/i);

        // Also verify inside a full Pi Pocket session tool call.
        const toolResults: string[] = [];
        const model = scriptedModel((request) => {
            const { messages } = request as {
                messages: { role: string; content: unknown }[];
            };
            const last = messages.at(-1);

            if (last?.role === "toolResult") {
                toolResults.push(JSON.stringify(last.content));

                return fauxAssistantMessage([fauxText("stopped")]);
            }

            return fauxAssistantMessage(
                [fauxToolCall("bash", { command: `touch ${JSON.stringify(markerFile)}` })],
                { stopReason: "toolUse" },
            );
        });

        const app = await openApp(model, join(root, "data-t1b"));
        const remove = app.registerWorkspaceProvider("ssh", sshProvider(connections, "box"));

        try {
            const id = await newSession(app, `ssh://box${workDir}`);

            await say(app, id, "run on untrusted host");
            assert.strictEqual(existsSync(markerFile), false);
            assert.strictEqual(toolResults.length, 1);
            assert.match(toolResults[0]!, /not trusted/i);
            assert.ok(connections.lastHostKeyError("box") instanceof HostKeyUnknownError);
        } finally {
            remove();
            await app.close();
        }
    } finally {
        connections.close();
    }
});

test(
    "T5a: killing ssh settles with lost connection, reaps remote group, and next exec reconnects",
    { skip },
    async () => {
        const sshd = fixture!;
        const workDir = join(root, "t5a-work");
        const pidFile = join(root, "t5a-ssh.pids");

        mkdirSync(workDir, { recursive: true });

        const sshWrapper = wrapSsh(workDir, pidFile);
        const connections = makeConnections("t5a-cfg", { ssh: sshWrapper });

        try {
            const scanned = await connections.scanHostKey("box");

            await connections.acceptHostKey("box", scanned.lines);

            const detected = await connections.detectPlatform("box");

            assert.strictEqual(detected.home, sshd.home);

            const env = connections.env("box", workDir);
            const markerDuration = `61.${randomInt(100_000, 999_999)}`;
            const doneFile = join(workDir, "done");
            const execPromise = env.exec(
                `sleep ${markerDuration}; touch ${JSON.stringify(doneFile)}`,
                undefined,
                context,
            );

            await until(
                () =>
                    findProcessesByMarker(markerDuration).length > 0 &&
                    liveRecordedPids(pidFile).length > 0,
                "remote sleep and live ssh process",
            );

            const sshPids = liveRecordedPids(pidFile);

            for (const pid of sshPids) {
                process.kill(pid, "SIGKILL");
            }

            const lostResult = await execPromise;

            assert.strictEqual(lostResult.ok, false);
            // SPIKE-FINDING: RemoteExecutionEnv.exec converts RemoteError({ code: "unknown", lost: true })
            // into ExecutionError("unknown", "pi-env connection lost") without cause or lost flag, so
            // isConnectionLost(lostResult.error) is false even though the message says "pi-env connection lost".
            assert.ok(lostResult.error instanceof ExecutionError);
            assert.strictEqual(lostResult.error.code, "unknown");
            assert.match(lostResult.error.message, /connection lost/i);
            assert.strictEqual(isConnectionLost(lostResult.error), false);
            // A dropped link must not be misclassified as a host-key error.
            assert.strictEqual(connections.lastHostKeyError("box"), undefined);

            await until(
                () => findProcessesByMarker(markerDuration).length === 0,
                "remote sleep process group to be reaped",
                5000,
            );
            assert.deepEqual(findProcessesByMarker(markerDuration), []);

            // Wait 3 s more and verify the follow-up touch never ran.
            await new Promise((resolve) => setTimeout(resolve, 3000));
            assert.strictEqual(existsSync(doneFile), false);

            // Next exec on the same env starts a fresh daemon and succeeds.
            let output = "";
            const next = await env.exec(
                "echo reconnected",
                {
                    onOutput: (text) => {
                        output += text;
                    },
                },
                context,
            );

            assert.strictEqual(next.ok, true);
            assert.strictEqual(next.value.exitCode, 0);
            assert.strictEqual(output, "reconnected\n");
            assert.strictEqual(connections.lastHostKeyError("box"), undefined);
        } finally {
            connections.close();
        }
    },
);

test(
    "T5b: app.close() interrupts a running remote bash tool without re-running it after restart",
    { skip },
    async () => {
        const sshd = fixture!;
        const workDir = join(root, "t5b-work");
        const dataDir = join(root, "data-t5b");
        const knownHostsFile = join(root, "t5b-known-hosts");
        const pidFile = join(root, "t5b-ssh.pids");

        mkdirSync(workDir, { recursive: true });

        const sshWrapper = wrapSsh(workDir, pidFile);
        const markerDuration = `62.${randomInt(100_000, 999_999)}`;
        const done2 = join(workDir, "done2");
        const firstConnections = makeConnections("t5b-cfg-1", {
            knownHostsFile,
            ssh: sshWrapper,
        });

        try {
            const scanned = await firstConnections.scanHostKey("box");

            await firstConnections.acceptHostKey("box", scanned.lines);

            const detected = await firstConnections.detectPlatform("box");

            assert.strictEqual(detected.home, sshd.home);

            const firstModel = scriptedModel((request) => {
                const { messages } = request as {
                    messages: { role: string; content: unknown }[];
                };

                if (messages.at(-1)?.role === "toolResult") {
                    return fauxAssistantMessage([fauxText("unexpected completion before restart")]);
                }

                return fauxAssistantMessage(
                    [
                        fauxToolCall("bash", {
                            command: `sleep ${markerDuration}; touch ${JSON.stringify(done2)}`,
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            });

            const first = await openApp(firstModel, dataDir);
            let activeConnections: MachineConnections = firstConnections;
            const globalState = globalThis as {
                __t5bSshProvider?: () => ReturnType<typeof sshProvider> & { shutdown: () => void };
            };

            globalState.__t5bSshProvider = () => ({
                ...sshProvider(activeConnections, "box"),
                shutdown: () => activeConnections.close(),
            });

            const dropInDir = join(dataDir, "extensions");

            mkdirSync(dropInDir, { recursive: true });
            writeFileSync(
                join(dropInDir, "t5b-ssh-provider.ts"),
                `/** T5b test SSH workspace provider registered during openApp before recovery. */
export default (host, web) => {
    const provider = globalThis.__t5bSshProvider();
    const remove = host.registerWorkspaceProvider("ssh", provider);
    web.onDispose(() => {
        remove();
        if (!host.closing()) {
            provider.shutdown();
        }
    });
};
`,
            );
            await first.setExtensionEnabled(owner(first), "t5b-ssh-provider.ts", true);

            const id = await newSession(first, `ssh://box${workDir}`);

            void first.commands
                .submit(id, owner(first), {
                    text: "start long remote command",
                    requestId: "t5b-1",
                })
                .catch(() => {});

            await until(
                () => findProcessesByMarker(markerDuration).length > 0,
                "remote sleep to start in first app",
            );

            // Slice 1's post-harness provider.shutdown() closes firstConnections after harness.close()
            // so the running bash call is recorded as interrupted rather than failed.
            await first.close();

            await until(
                () =>
                    findProcessesByMarker(markerDuration).length === 0 &&
                    liveRecordedPids(pidFile).length === 0,
                "remote process group and ssh client to exit after close",
                5000,
            );
            assert.deepEqual(findProcessesByMarker(markerDuration), []);
            assert.deepEqual(liveRecordedPids(pidFile), []);
            assert.strictEqual(existsSync(done2), false);

            // Reopen the app on the same data folder with the provider loaded before recovery.
            const secondConnections = makeConnections("t5b-cfg-2", { knownHostsFile });

            activeConnections = secondConnections;
            const resumedToolResults: string[] = [];
            let followUpCalled = false;
            const secondModel = scriptedModel((request) => {
                const { messages } = request as {
                    messages: { role: string; content: unknown }[];
                };
                const last = messages.at(-1);

                if (last?.role === "toolResult") {
                    const text = JSON.stringify(last.content);

                    resumedToolResults.push(text);

                    return fauxAssistantMessage([fauxText("saw tool result")]);
                }

                if (
                    !followUpCalled &&
                    JSON.stringify(last?.content).includes("run after restart")
                ) {
                    followUpCalled = true;

                    return fauxAssistantMessage(
                        [fauxToolCall("bash", { command: "echo after-restart" })],
                        { stopReason: "toolUse" },
                    );
                }

                return fauxAssistantMessage([fauxText("ok")]);
            });

            const second = await openApp(secondModel, dataDir);

            try {
                // Wait for the interrupted tool call to be reported to the model on resume.
                await until(
                    () => resumedToolResults.length > 0 && !second.isBusy(id),
                    "interrupted tool result after restart",
                );

                assert.match(
                    resumedToolResults[0]!,
                    /Tool bash was interrupted and may have partially run/,
                );
                assert.strictEqual(existsSync(done2), false);

                // A new tool call after the restart succeeds.
                await say(second, id, "run after restart");
                assert.ok(
                    resumedToolResults.some((text) => text.includes("after-restart")),
                    "new bash tool call after restart succeeded",
                );
                assert.strictEqual(existsSync(done2), false);
            } finally {
                await second.close();
                secondConnections.close();
                delete globalState.__t5bSshProvider;
            }
        } finally {
            firstConnections.close();
        }
    },
);
