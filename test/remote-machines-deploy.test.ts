/**
 * Real-`sshd` tests for Rule 28 (partial write after killed `ssh`, followed by fresh-read `edit`)
 * and Rule 31 (deployed daemon hash verification before every start; corrupt upload cleanup).
 */
import { cleanUp, context, newSession, openApp, root, say, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { packagedDaemon } from "@earendil-works/pi-env";
import { createRemoteMachinesRuntime } from "../src/server/extensions/remote-machines.ts";
import { findExecutable, startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const currentUser = userInfo().username;
const { fixture, skip } = await startSshdOrSkip({ baseDir: root });

const unhandledRejections: unknown[] = [];

const onUnhandledRejection = (reason: unknown): void => {
    unhandledRejections.push(reason);
};

process.on("unhandledRejection", onUnhandledRejection);

after(async () => {
    process.off("unhandledRejection", onUnhandledRejection);
    await fixture?.stop();
    assert.deepEqual(
        unhandledRejections,
        [],
        `expected zero unhandled rejections, saw ${unhandledRejections.length}`,
    );
    cleanUp();
});

function sha256File(filePath: string): string {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function readPids(pidFile: string): number[] {
    if (!existsSync(pidFile)) {
        return [];
    }

    return readFileSync(pidFile, "utf8")
        .split(/\r?\n/)
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter((pid) => Number.isFinite(pid) && pid > 0);
}

/**
 * Create a wrapper around real `ssh` that records the real `ssh` child PID to `pidFile` and,
 * when running `serve --token`, paces large stdin writes (> 16 KiB) in 64 KiB steps so the test
 * can deterministically catch a 5 MiB `writeFile` while bytes are actively in flight on the target.
 */
function createPacedSshWrapper(dir: string, pidFile: string): string {
    const realSsh = findExecutable("ssh");

    assert.ok(realSsh !== undefined, "ssh binary must exist");
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    const script = join(dir, "paced-ssh.mjs");
    const wrapper = join(dir, "paced-ssh");

    writeFileSync(
        script,
        `import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const isServe = args.includes("--token");

const child = spawn(${JSON.stringify(realSsh)}, args, {
    stdio: isServe ? ["pipe", "inherit", "inherit"] : "inherit",
});

if (child.pid !== undefined) {
    appendFileSync(${JSON.stringify(pidFile)}, String(child.pid) + "\\n");
}

if (isServe) {
    let queue = Promise.resolve();
    const STEP = 64 * 1024;

    const writeChunk = (buf) =>
        new Promise((resolve) => {
            if (child.stdin.destroyed) {
                resolve();
                return;
            }
            if (child.stdin.write(buf)) {
                resolve();
            } else {
                child.stdin.once("drain", resolve);
            }
        });

    process.stdin.on("data", (chunk) => {
        queue = queue.then(async () => {
            if (chunk.length <= 16 * 1024) {
                await writeChunk(chunk);
                return;
            }
            for (let off = 0; off < chunk.length; off += STEP) {
                if (child.stdin.destroyed) {
                    return;
                }
                await writeChunk(chunk.subarray(off, off + STEP));
                await new Promise((resolve) => setTimeout(resolve, 15));
            }
        });
    });

    process.stdin.on("end", () => {
        queue.finally(() => {
            if (!child.stdin.destroyed) {
                child.stdin.end();
            }
        });
    });

    child.stdin.on("error", () => {});
}

process.on("SIGTERM", () => child.kill("SIGTERM"));
process.on("SIGINT", () => child.kill("SIGINT"));
child.on("exit", (code, signal) => {
    if (signal !== null) {
        process.kill(process.pid, signal);
    } else {
        process.exit(code ?? 0);
    }
});
`,
        { mode: 0o700 },
    );

    writeFileSync(
        wrapper,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
        { mode: 0o700 },
    );
    chmodSync(wrapper, 0o700);

    return wrapper;
}

/**
 * Create a wrapper around real `ssh` that flips one byte of stdin ONLY for `deployDaemon`'s upload
 * command (`cat > "$t"` + `pi-env upload is corrupt`), passing all other `ssh` commands through.
 */
function createCorruptUploadSshWrapper(dir: string): string {
    const realSsh = findExecutable("ssh");

    assert.ok(realSsh !== undefined, "ssh binary must exist");
    mkdirSync(dir, { recursive: true, mode: 0o700 });

    const script = join(dir, "corrupt-upload-ssh.mjs");
    const wrapper = join(dir, "corrupt-upload-ssh");

    writeFileSync(
        script,
        `import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const remoteCmd = args.at(-1) ?? "";
const isUpload = remoteCmd.includes('cat > "$t"') && remoteCmd.includes("pi-env upload is corrupt");

if (!isUpload) {
    const child = spawn(${JSON.stringify(realSsh)}, args, { stdio: "inherit" });

    child.on("exit", (code, signal) => {
        if (signal !== null) {
            process.kill(process.pid, signal);
        } else {
            process.exit(code ?? 0);
        }
    });
} else {
    const chunks = [];

    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => {
        const payload = Buffer.concat(chunks);

        if (payload.length > 0) {
            payload[0] ^= 0xff;
        }

        const child = spawn(${JSON.stringify(realSsh)}, args, {
            stdio: ["pipe", "inherit", "inherit"],
        });

        child.stdin.on("error", () => {});
        child.stdin.end(payload);
        child.on("exit", (code, signal) => {
            if (signal !== null) {
                process.kill(process.pid, signal);
            } else {
                process.exit(code ?? 0);
            }
        });
    });
}
`,
        { mode: 0o700 },
    );

    writeFileSync(
        wrapper,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`,
        { mode: 0o700 },
    );
    chmodSync(wrapper, 0o700);

    return wrapper;
}

test(
    "rule 28: killing ssh mid-write of 5 MB reports failure, exposes remote file state, and next edit reads fresh before writing",
    { skip },
    async () => {
        const sshd = fixture!;
        const dataDir = join(root, "deploy-rule28");
        const pidFile = join(root, "deploy-rule28-pids.txt");
        const pacedSsh = createPacedSshWrapper(join(root, "deploy-rule28-wrap"), pidFile);

        const targetFile = join(sshd.home, "partial-write-5mb.txt");
        const oldContent = "OLD-CONTENT-BEFORE-5MB-WRITE\n";

        writeFileSync(targetFile, oldContent, "utf8");

        const payloadHeader = "NEW-5MB-WRITE-PREFIX-LINE\n";
        const payloadTail = "NEW-5MB-TAIL-NEVER-LANDED\n";
        const fiveMbSize = 5 * 1024 * 1024;
        const fillerLen =
            fiveMbSize - Buffer.byteLength(payloadHeader) - Buffer.byteLength(payloadTail);
        const fiveMbContent = payloadHeader + "Z".repeat(fillerLen) + payloadTail;

        assert.equal(Buffer.byteLength(fiveMbContent, "utf8"), fiveMbSize);

        const toolResults: { text: string; isError: boolean }[] = [];
        const model = fauxProvider({
            tokensPerSecond: 100_000_000,
            tokenSize: { min: 1024 * 1024, max: 2 * 1024 * 1024 },
            models: [{ id: "faux-1", contextWindow: 10_000_000, maxTokens: 4_000_000 }],
        });

        model.setResponses(
            Array.from({ length: 100 }, () => (request: unknown) => {
                const { messages } = request as {
                    messages: { role: string; isError?: boolean; content: unknown }[];
                };
                const last = messages.at(-1);

                if (last?.role === "toolResult") {
                    const parts = Array.isArray(last.content)
                        ? (last.content as { type?: string; text?: string }[])
                        : [];
                    const text = parts
                        .filter((part) => part.type === "text")
                        .map((part) => part.text ?? "")
                        .join("\n");

                    toolResults.push({ text, isError: last.isError === true });

                    return fauxAssistantMessage([fauxText("done")]);
                }

                const userText = JSON.stringify(last?.content ?? "");

                if (userText.includes("DO_WARMUP")) {
                    return fauxAssistantMessage(
                        [fauxToolCall("bash", { command: "echo WARMUP-OK" })],
                        {
                            stopReason: "toolUse",
                        },
                    );
                }

                if (userText.includes("DO_WRITE_5MB")) {
                    return fauxAssistantMessage(
                        [fauxToolCall("write", { path: targetFile, content: fiveMbContent })],
                        { stopReason: "toolUse" },
                    );
                }

                if (userText.includes("DO_EDIT_STALE_TAIL")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("edit", {
                                path: targetFile,
                                edits: [
                                    {
                                        oldText: "NEW-5MB-TAIL-NEVER-LANDED",
                                        newText: "SHOULD-NOT-MATCH",
                                    },
                                ],
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                if (userText.includes("DO_EDIT_FRESH_READ")) {
                    return fauxAssistantMessage(
                        [
                            fauxToolCall("edit", {
                                path: targetFile,
                                edits: [
                                    {
                                        oldText: "FRESH-DISK-SENTINEL-ONLY-READ-SEES",
                                        newText: "EDITED-VIA-FRESH-READ-OK",
                                    },
                                ],
                            }),
                        ],
                        { stopReason: "toolUse" },
                    );
                }

                return fauxAssistantMessage([fauxText("ok")]);
            }),
        );

        const app = await openApp(model, dataDir);
        const runtime = createRemoteMachinesRuntime(
            { dataDir: app.dataDir, redactHidden: (text, id) => app.hidden.replace(text, id) },
            { ssh: pacedSsh },
        );
        const unregister = app.registerWorkspaceProvider("ssh", runtime.provider);

        try {
            await runtime.registry.add({
                id: "box",
                name: "Box",
                host: "127.0.0.1",
                user: currentUser,
                port: sshd.port,
                identityFile: sshd.userKeyFile,
            });
            const scanned = await runtime.connections()!.scanHostKey("box");

            await runtime.connections()!.acceptHostKey("box", scanned.lines);
            runtime.invalidateKnownHosts();
            const detected = await runtime.connections()!.testConnection("box");

            await runtime.registry.setPlatform("box", detected);

            const sessionId = await newSession(app, `ssh://box${sshd.home}`);

            // Warm up so the daemon ssh PID is recorded in pidFile.
            await say(app, sessionId, "DO_WARMUP");
            assert.equal(toolResults.at(-1)?.isError, false);
            assert.ok(toolResults.at(-1)?.text.includes("WARMUP-OK"));

            const daemonPid = readPids(pidFile).at(-1);

            assert.ok(daemonPid !== undefined, "expected recorded daemon ssh PID");

            // Start the 5 MB model write and kill the recorded ssh PID as soon as targetFile grows.
            let killedAtSize = -1;
            const writePromise = say(app, sessionId, "DO_WRITE_5MB");

            writePromise.catch(() => {});

            await until(() => {
                if (!existsSync(targetFile)) {
                    return false;
                }

                const size = statSync(targetFile).size;

                if (size > Buffer.byteLength(oldContent) && size < fiveMbSize) {
                    killedAtSize = size;

                    try {
                        process.kill(daemonPid, "SIGKILL");
                    } catch {
                        // Already exited.
                    }

                    return true;
                }

                return false;
            }, "remote 5 MB target file to begin growing mid-write");

            await writePromise;

            const writeResult = toolResults.at(-1);

            assert.ok(writeResult !== undefined, "expected write tool result");
            assert.equal(
                writeResult.isError,
                true,
                `expected killed 5 MB write to fail, got ${JSON.stringify(writeResult)}`,
            );
            assert.match(
                writeResult.text,
                /connection lost|closed|failed|unknown/i,
                `expected write failure diagnostic, got ${JSON.stringify(writeResult.text)}`,
            );

            // Observe and verify remote file state after mid-write kill:
            // pi-env's `write` opens the target path directly ("w") and streams 512 KiB chunks
            // (non-atomic), so killing ssh mid-write leaves a partial file (0 < size < 5 MiB).
            const finalSizeAfterKill = existsSync(targetFile) ? statSync(targetFile).size : -1;

            assert.ok(
                finalSizeAfterKill > 0 && finalSizeAfterKill < fiveMbSize,
                `expected partial file (0 < size < ${fiveMbSize}), killedAt=${killedAtSize}, finalSize=${finalSizeAfterKill}`,
            );

            // Next call #1: edit trying to match tail text that never landed must FAIL because
            // edit performs a fresh remote read and sees only the actual disk content.
            await say(app, sessionId, "DO_EDIT_STALE_TAIL");
            const staleEditResult = toolResults.at(-1);

            assert.ok(staleEditResult !== undefined);
            assert.equal(
                staleEditResult.isError,
                true,
                "edit targeting unlanded tail text must fail on fresh read",
            );

            // Place a fresh sentinel on the remote file on disk (outside the model's history) so
            // only a fresh remote read by `edit` can observe it and replace it.
            writeFileSync(
                targetFile,
                "HEAD-LINE\nFRESH-DISK-SENTINEL-ONLY-READ-SEES\nTAIL-LINE\n",
                "utf8",
            );

            await say(app, sessionId, "DO_EDIT_FRESH_READ");
            const freshEditResult = toolResults.at(-1);

            assert.ok(freshEditResult !== undefined);
            assert.equal(
                freshEditResult.isError,
                false,
                `expected fresh-read edit to succeed, got ${JSON.stringify(freshEditResult)}`,
            );

            const afterEditDisk = readFileSync(targetFile, "utf8");

            assert.ok(afterEditDisk.includes("EDITED-VIA-FRESH-READ-OK"));
            assert.equal(afterEditDisk.includes("FRESH-DISK-SENTINEL-ONLY-READ-SEES"), false);
        } finally {
            unregister();
            runtime.close();
            await app.close();
        }
    },
);

test(
    "rule 31: tampered deployed daemon is replaced before running and never executes",
    { skip },
    async () => {
        const sshd = fixture!;
        const dataDir = join(root, "deploy-rule31-tamper");
        const markerFile = join(root, "deploy-rule31-tamper-marker");

        rmSync(markerFile, { force: true });

        const runtime = createRemoteMachinesRuntime({ dataDir });

        try {
            await runtime.registry.add({
                id: "box",
                name: "Box",
                host: "127.0.0.1",
                user: currentUser,
                port: sshd.port,
                identityFile: sshd.userKeyFile,
            });
            const connections = runtime.connections()!;
            const scanned = await connections.scanHostKey("box");

            await connections.acceptHostKey("box", scanned.lines);
            runtime.invalidateKnownHosts();
            const detected = await connections.testConnection("box");

            await runtime.registry.setPlatform("box", detected);

            const expectedBinary = packagedDaemon(detected);
            const expectedSha = sha256File(expectedBinary);
            const toolsDir = join(sshd.home, ".pi", "mobile", "tools");
            const deployedName = `pi-env-${expectedSha.slice(0, 32)}`;
            const deployedPath = join(toolsDir, deployedName);

            assert.equal(
                existsSync(deployedPath),
                true,
                `expected deployed daemon at ${deployedPath}`,
            );
            assert.equal(sha256File(deployedPath), expectedSha);

            // Close the connection first (releasing the running binary on Linux) then replace the
            // deployed daemon with an executable script that creates `markerFile` if ever run.
            connections.close("box");
            rmSync(deployedPath, { force: true });
            writeFileSync(
                deployedPath,
                `#!/bin/sh\ntouch ${JSON.stringify(markerFile)}\nexit 99\n`,
                { mode: 0o700 },
            );
            chmodSync(deployedPath, 0o700);
            assert.notEqual(sha256File(deployedPath), expectedSha);

            const env = connections.env("box", sshd.home);
            const execResult = await env.exec("echo REDEPLOY-VERIFIED-OK", {}, context);

            assert.equal(execResult.ok, true, `expected command to succeed after redeploy`);
            assert.equal(
                existsSync(markerFile),
                false,
                "tampered daemon script must NEVER have executed",
            );
            assert.equal(
                sha256File(deployedPath),
                expectedSha,
                "deployed daemon SHA-256 must match packaged binary again",
            );
        } finally {
            runtime.close();
        }
    },
);

test(
    "rule 31: corrupt upload fails, leaves no final or temp daemon file, and next plain ssh attempt succeeds",
    { skip },
    async () => {
        const sshd = fixture!;
        const toolsDir = join(sshd.home, ".pi", "mobile", "tools");

        // Remove any previously deployed daemon so upload actually runs.
        rmSync(toolsDir, { recursive: true, force: true });

        const corruptSsh = createCorruptUploadSshWrapper(join(root, "deploy-rule31-corrupt-wrap"));
        const dataDir = join(root, "deploy-rule31-corrupt");
        const corruptRuntime = createRemoteMachinesRuntime({ dataDir }, { ssh: corruptSsh });

        try {
            await corruptRuntime.registry.add({
                id: "box",
                name: "Box",
                host: "127.0.0.1",
                user: currentUser,
                port: sshd.port,
                identityFile: sshd.userKeyFile,
            });
            const connections = corruptRuntime.connections()!;
            const scanned = await connections.scanHostKey("box");

            await connections.acceptHostKey("box", scanned.lines);
            corruptRuntime.invalidateKnownHosts();

            await assert.rejects(
                () => connections.testConnection("box"),
                (error: unknown) => error instanceof Error && /corrupt/i.test(error.message),
                "expected corrupt upload to fail with corruption error",
            );

            // Verify neither the final daemon nor any `.pi-env.*` temp file remains in toolsDir.
            const leftover = existsSync(toolsDir) ? readdirSync(toolsDir) : [];

            assert.deepEqual(
                leftover,
                [],
                `expected no final or temp daemon files after corrupt upload, found ${JSON.stringify(leftover)}`,
            );
        } finally {
            corruptRuntime.close();
        }

        // Next attempt through plain `ssh` on the same dataDir succeeds cleanly.
        const plainRuntime = createRemoteMachinesRuntime({ dataDir });

        try {
            const connections = plainRuntime.connections()!;
            const detected = await connections.testConnection("box");
            const expectedSha = sha256File(packagedDaemon(detected));
            const deployedPath = join(toolsDir, `pi-env-${expectedSha.slice(0, 32)}`);

            assert.equal(existsSync(deployedPath), true, "expected plain ssh deploy to succeed");
            assert.equal(sha256File(deployedPath), expectedSha);

            const env = connections.env("box", sshd.home);
            const execResult = await env.exec("echo PLAIN-SSH-OK", {}, context);

            assert.equal(execResult.ok, true);
        } finally {
            plainRuntime.close();
        }
    },
);
