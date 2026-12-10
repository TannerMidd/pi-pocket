import { cleanUp, newSession, openApp, owner, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { hostKeyAlias } from "../src/server/extensions/remote-machines/connections.ts";
import { MachineRegistry } from "../src/server/extensions/remote-machines/registry.ts";
import { findProcessesByMarker, startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const currentUser = userInfo().username;
const { fixture, skip } = await startSshdOrSkip({ baseDir: root });

after(async () => {
    await fixture?.stop();
    cleanUp();
});

async function seedBox(dataDir: string, sshd: NonNullable<typeof fixture>) {
    const remoteDir = join(dataDir, "x.pocket-remote");
    const registry = new MachineRegistry(remoteDir);

    await registry.add({
        id: "box",
        name: "Restart Box",
        host: "127.0.0.1",
        port: sshd.port,
        user: currentUser,
        identityFile: sshd.userKeyFile,
    });
    await registry.setPlatform("box", {
        platform: "linux",
        arch: "x64",
        home: sshd.home,
    });
    const pub = readFileSync(`${sshd.hostKeyFile}.pub`, "utf8").trim();

    writeFileSync(join(remoteDir, "known_hosts"), `${hostKeyAlias("box")} ${pub}\n`, {
        mode: 0o600,
    });

    return remoteDir;
}

test(
    "rule 25: restart through remote-machines module kills remote process via shutdown(), resumes as interrupted without re-running, and reload ends running command as failed",
    { skip },
    async () => {
        const sshd = fixture!;
        const dataDir = join(root, "restart-module-data");
        const workDir = join(sshd.home, "restart-work");

        mkdirSync(workDir, { recursive: true });
        const remoteDir = await seedBox(dataDir, sshd);
        const sshConfigMarker = join(remoteDir, "ssh_config");

        // --- Part A: Server restart (app.close() -> provider.shutdown()) ---
        const marker1 = `57.${randomInt(100_000, 999_999)}`;
        const done1 = join(workDir, "done-restart");
        const firstModel = scriptedModel((request) => {
            const { messages } = request as {
                messages: { role: string; content: unknown }[];
            };

            if (messages.at(-1)?.role === "toolResult") {
                return fauxAssistantMessage([fauxText("unexpected before restart")]);
            }

            return fauxAssistantMessage(
                [
                    fauxToolCall("bash", {
                        command: `sleep ${marker1}; touch ${JSON.stringify(done1)}`,
                    }),
                ],
                { stopReason: "toolUse" },
            );
        });

        const first = await openApp(firstModel, dataDir);

        await first.setExtensionEnabled(owner(first), "remote-machines.ts", true);
        const sessionId = await newSession(first, `ssh://box${workDir}`);

        void first.commands
            .submit(sessionId, owner(first), {
                text: "start long remote command",
                requestId: "r25-restart",
            })
            .catch(() => {});

        await until(
            () => findProcessesByMarker(marker1).length > 0,
            "remote sleep to start before restart",
        );

        // Close app WITHOUT closing any connection manually; provider.shutdown() handles it.
        const tClose = Date.now();

        await first.close();
        await until(
            () =>
                findProcessesByMarker(marker1).length === 0 &&
                findProcessesByMarker(sshConfigMarker).length === 0,
            "provider.shutdown() to kill remote process and ssh client within 5 s",
            5_000,
        );
        assert.ok(Date.now() - tClose < 5_000);
        assert.equal(existsSync(done1), false);

        // Reopen on the same data folder (remote-machines.ts stays enabled; registry + known_hosts persist).
        const secondResults: string[] = [];
        let nextCommand: string | undefined;
        const secondModel = scriptedModel((request) => {
            const { messages } = request as {
                messages: { role: string; content: unknown }[];
            };
            const last = messages.at(-1);

            if (last?.role === "toolResult") {
                secondResults.push(JSON.stringify(last.content));

                return fauxAssistantMessage([fauxText("saw result")]);
            }

            if (nextCommand !== undefined) {
                const cmd = nextCommand;

                nextCommand = undefined;

                return fauxAssistantMessage([fauxToolCall("bash", { command: cmd })], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText("ok")]);
        });

        const second = await openApp(secondModel, dataDir);

        try {
            await until(
                () => secondResults.length > 0 && !second.isBusy(sessionId),
                "interrupted tool result after restart",
            );
            assert.match(secondResults[0]!, /Tool bash was interrupted and may have partially run/);
            assert.equal(existsSync(done1), false);

            // A new call after restart succeeds.
            nextCommand = "echo after-restart-ok";
            await say(second, sessionId, "run after restart");
            assert.ok(
                secondResults.some((text) => text.includes("after-restart-ok")),
                "follow-up bash after restart succeeded",
            );
            assert.equal(existsSync(done1), false);

            // --- Part B: Live module reload (off then on while a command runs) ---
            const marker2 = `56.${randomInt(100_000, 999_999)}`;
            const done2 = join(workDir, "done-reload");
            const countBeforeReload = secondResults.length;

            nextCommand = `sleep ${marker2}; touch ${JSON.stringify(done2)}`;
            void second.commands
                .submit(sessionId, owner(second), {
                    text: "start reload sleep",
                    requestId: "r25-reload",
                })
                .catch(() => {});

            await until(
                () => findProcessesByMarker(marker2).length > 0,
                "remote sleep to start before module reload",
            );

            const tReload = Date.now();

            await second.setExtensionEnabled(owner(second), "remote-machines.ts", false);
            await second.setExtensionEnabled(owner(second), "remote-machines.ts", true);

            await until(
                () =>
                    findProcessesByMarker(marker2).length === 0 &&
                    secondResults.length > countBeforeReload &&
                    !second.isBusy(sessionId),
                "reload to kill remote process and finish running call as failed within 5 s",
                5_000,
            );
            assert.ok(Date.now() - tReload < 5_000);
            assert.match(
                secondResults[countBeforeReload]!,
                /connection closed|connection lost/i,
                `reload should end running call with connection-closed error, got: ${secondResults[countBeforeReload]}`,
            );
            assert.equal(existsSync(done2), false);

            // A new call after reload works again.
            nextCommand = "echo after-reload-ok";
            await say(second, sessionId, "run after reload");
            assert.ok(
                secondResults.some((text) => text.includes("after-reload-ok")),
                "follow-up bash after reload succeeded",
            );
        } finally {
            await second.close();
        }
    },
);

test(
    "rule 26: app.commands.abort (Stop button) kills the running remote process group within 5 s",
    { skip },
    async () => {
        const sshd = fixture!;
        const dataDir = join(root, "abort-module-data");
        const workDir = join(sshd.home, "abort-work");

        mkdirSync(workDir, { recursive: true });
        await seedBox(dataDir, sshd);

        const marker = `55.${randomInt(100_000, 999_999)}`;
        const doneFile = join(workDir, "done-abort");
        const model = scriptedModel((request) => {
            const { messages } = request as {
                messages: { role: string; content: unknown }[];
            };

            if (messages.at(-1)?.role === "toolResult") {
                return fauxAssistantMessage([fauxText("aborted")]);
            }

            return fauxAssistantMessage(
                [
                    fauxToolCall("bash", {
                        command: `sleep ${marker}; touch ${JSON.stringify(doneFile)}`,
                    }),
                ],
                { stopReason: "toolUse" },
            );
        });

        const app = await openApp(model, dataDir);

        try {
            await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
            const sessionId = await newSession(app, `ssh://box${workDir}`);

            void app.commands
                .submit(sessionId, owner(app), {
                    text: "start abortable sleep",
                    requestId: "r26-abort",
                })
                .catch(() => {});

            await until(
                () => findProcessesByMarker(marker).length > 0,
                "remote sleep to start before abort",
            );

            const tAbort = Date.now();

            await app.commands.abort(sessionId, owner(app));
            await until(
                () => findProcessesByMarker(marker).length === 0 && !app.isBusy(sessionId),
                "abort to reap remote process group within 5 s",
                5_000,
            );
            assert.ok(Date.now() - tAbort < 5_000);
            assert.equal(existsSync(doneFile), false);
        } finally {
            await app.close();
        }
    },
);
