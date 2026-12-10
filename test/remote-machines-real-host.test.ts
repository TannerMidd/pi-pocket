/**
 * Opt-in end-to-end test against a real remote SSH machine (Linux or macOS).
 *
 * Skipped automatically unless `PI_POCKET_SSH_TEST_HOST` is set. Uses a temporary Pi Pocket data
 * folder and app-owned `known_hosts` (never reads or modifies `~/.ssh`), and never reads the
 * identity file at `PI_POCKET_SSH_TEST_KEY`.
 *
 * ## Preparing a test machine
 *
 * 1. Create a dedicated low-privilege user (for example `pocket-test`, with no `sudo` access) and
 *    a dedicated scratch folder it owns (for example `/tmp/pocket-ssh-test` or
 *    `/Users/pocket-test/pocket-ssh-test`; must be at least 8 characters and not equal to `$HOME`).
 * 2. Authorize one dedicated key in that user's `~/.ssh/authorized_keys` with `restrict` (OpenSSH
 *    7.2+ disables port/agent/X11 forwarding and PTYs automatically):
 *
 *        restrict,from="<your-server-ip>" ssh-ed25519 AAAA... pocket-test
 *
 * 3. Read the machine's host key SHA-256 fingerprint out of band on the machine itself:
 *    - Linux: `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`
 *    - macOS (enable System Settings -> General -> Sharing -> Remote Login first):
 *      `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`
 *
 * 4. Run the test:
 *
 *        PI_POCKET_SSH_TEST_HOST=myhost.example \
 *        PI_POCKET_SSH_TEST_USER=pocket-test \
 *        PI_POCKET_SSH_TEST_PORT=22 \
 *        PI_POCKET_SSH_TEST_KEY=/path/to/pocket_test_ed25519 \
 *        PI_POCKET_SSH_TEST_HOSTKEY_SHA256=SHA256:... \
 *        PI_POCKET_SSH_TEST_DIR=/tmp/pocket-ssh-test \
 *        node --test test/remote-machines-real-host.test.ts
 *
 *    Optional: set `PI_POCKET_SSH_TEST_MANUAL_SLEEP=1` to include the interactive sleep/dead-link
 *    check (you will be prompted to put the remote machine to sleep).
 *
 * Note: the test cleans up everything it creates inside `PI_POCKET_SSH_TEST_DIR`, and leaves the
 * `pi-env` daemon binary under the remote user's `~/.pi/mobile/tools/` (remove it manually with
 * `rm -rf ~/.pi/mobile/tools` if you no longer need it).
 */
import { type App, cleanUp, openApp, owner, root, say, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, posix } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { withQuietLimit } from "../src/server/deadline.ts";
import { MachineConnections } from "../src/server/extensions/remote-machines/connections.ts";
import { createHandler } from "../src/server/http.ts";
import { wrapSsh } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const hostEnv = process.env.PI_POCKET_SSH_TEST_HOST?.trim() ?? "";
const skipReason =
    hostEnv === "" ? "opt-in real-host test (set PI_POCKET_SSH_TEST_HOST to run)" : undefined;

after(() => {
    cleanUp();
});

function normalizeRemoteDir(dir: string): string {
    const trimmed = dir.trim();

    if (trimmed === "/") {
        return "/";
    }

    return trimmed.replace(/\/+$/, "");
}

function readPids(pidFile: string): number[] {
    if (!existsSync(pidFile)) {
        return [];
    }

    return readFileSync(pidFile, "utf8")
        .split(/\r?\n/)
        .map((line) => Number(line.trim()))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function directiveModel(toolResults: { isError: boolean; text: string }[]) {
    return scriptedModel((request) => {
        const last = request.messages.findLast((message) => message.role !== "system");

        if (last?.role === "toolResult") {
            const text =
                typeof last.content === "string"
                    ? last.content
                    : last.content
                          .filter((block) => block.type === "text")
                          .map((block) => block.text)
                          .join("\n");

            toolResults.push({ isError: last.isError === true, text });

            return fauxAssistantMessage([fauxText("done")]);
        }

        if (last?.role === "user") {
            const text =
                typeof last.content === "string"
                    ? last.content
                    : last.content
                          .filter((block) => block.type === "text")
                          .map((block) => block.text)
                          .join("\n");
            const match = /CALL:([a-z_]+):([\s\S]+)$/.exec(text);

            if (match !== null) {
                const toolName = match[1]!;
                const args = JSON.parse(match[2]!) as Parameters<typeof fauxToolCall>[1];

                return fauxAssistantMessage([fauxToolCall(toolName, args)], {
                    stopReason: "toolUse",
                });
            }
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
}

test("opt-in real-host SSH end-to-end suite", { skip: skipReason }, async () => {
    const user = process.env.PI_POCKET_SSH_TEST_USER?.trim() ?? "";
    const portRaw = process.env.PI_POCKET_SSH_TEST_PORT?.trim() ?? "";
    const keyPath = process.env.PI_POCKET_SSH_TEST_KEY?.trim() ?? "";
    const expectedSha256 = process.env.PI_POCKET_SSH_TEST_HOSTKEY_SHA256?.trim() ?? "";
    const rawDir = process.env.PI_POCKET_SSH_TEST_DIR?.trim() ?? "";
    const manualSleep = process.env.PI_POCKET_SSH_TEST_MANUAL_SLEEP === "1";

    assert.ok(user !== "", "PI_POCKET_SSH_TEST_USER is required");
    assert.ok(keyPath !== "", "PI_POCKET_SSH_TEST_KEY is required");
    assert.ok(
        expectedSha256.startsWith("SHA256:"),
        `PI_POCKET_SSH_TEST_HOSTKEY_SHA256 must start with SHA256:, got ${JSON.stringify(expectedSha256)}`,
    );

    const testDir = normalizeRemoteDir(rawDir);

    assert.ok(
        testDir.length >= 8 && testDir.startsWith("/"),
        `PI_POCKET_SSH_TEST_DIR must be an absolute path of at least 8 characters, got ${JSON.stringify(rawDir)}`,
    );

    const port = portRaw === "" ? 22 : Number(portRaw);

    assert.ok(
        Number.isInteger(port) && port >= 1 && port <= 65535,
        `PI_POCKET_SSH_TEST_PORT must be 1..65535, got ${JSON.stringify(portRaw)}`,
    );

    const dataDir = join(root, "real-host-data");
    const pidFile = join(root, "real-host-ssh.pids");
    const sshWrapper = wrapSsh(join(root, "real-host-wrap"), pidFile);
    const toolResults: { isError: boolean; text: string }[] = [];
    const app = await openApp(directiveModel(toolResults), dataDir);
    const seamKey = "__rmRealHostSeam";
    const scope = globalThis as Record<string, unknown>;

    scope[seamKey] = {
        ssh: sshWrapper,
        client: false,
        extensionName: "rm-real-host",
    };

    const modUrl = pathToFileURL(
        join(process.cwd(), "src/server/extensions/remote-machines.ts"),
    ).href;
    const dropInDir = join(dataDir, "extensions");

    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(
        join(dropInDir, "rm-real-host.ts"),
        `/** Seam loader for opt-in real-host SSH test. */
import createRemoteMachines from ${JSON.stringify(modUrl)};
export const pocketApi = 2;
export default function (host, web) {
    return createRemoteMachines(host, web, globalThis[${JSON.stringify(seamKey)}]);
}
`,
    );

    await app.setExtensionEnabled(owner(app), "rm-real-host.ts", true);
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const ownerUser = owner(app);
    const token = app.config.ownerToken;

    const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
        const method = init.method ?? (init.body === undefined ? "GET" : "POST");
        const response = await fetch(`${base}/api/x/rm-real-host/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                ...(init.body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        });
        const text = await response.text();
        let data: unknown = text;

        try {
            data = JSON.parse(text);
        } catch {
            // Non-JSON response.
        }

        return { status: response.status, data };
    };

    const runFolder = posix.join(testDir, `run-${Date.now()}`);
    let cleanupEnv: ReturnType<App["envFor"]> | undefined;
    let probeConnections: MachineConnections | undefined;

    try {
        // 1. Add machine (never reads keyPath; passes only its path).
        const added = await call("machines", {
            method: "POST",
            body: {
                id: "realhost",
                name: "Real Test Host",
                host: hostEnv,
                port,
                user,
                identityFile: keyPath,
            },
        });

        assert.equal(added.status, 200, `add failed: ${JSON.stringify(added)}`);

        // 2. Scan + verify out-of-band SHA-256 fingerprint before accepting!
        const scanned = await call("machines/realhost/scan", { method: "POST", body: {} });

        assert.equal(scanned.status, 200, `scan failed: ${JSON.stringify(scanned)}`);
        const scanData = scanned.data as {
            token: string;
            fingerprints: { type: string; sha256: string }[];
        };
        const scannedShaList = scanData.fingerprints.map((fp) => fp.sha256);

        assert.ok(
            scannedShaList.includes(expectedSha256),
            `Scanned host key fingerprint mismatch! expected=${expectedSha256} scanned=${JSON.stringify(scannedShaList)}`,
        );

        const accepted = await call("machines/realhost/accept", {
            method: "POST",
            body: { token: scanData.token },
        });

        assert.equal(accepted.status, 200, `accept failed: ${JSON.stringify(accepted)}`);

        // 3. Test connection + refuse _DIR === remote home.
        const tested = await call("machines/realhost/test", { method: "POST", body: {} });

        assert.equal(tested.status, 200, `test failed: ${JSON.stringify(tested)}`);
        const testData = tested.data as {
            ok: boolean;
            platform?: string;
            arch?: string;
            home?: string;
            reason?: string;
        };

        assert.equal(testData.ok, true, `test connection failed: ${testData.reason ?? ""}`);
        assert.ok(testData.home !== undefined);

        const normalizedHome = normalizeRemoteDir(testData.home);

        assert.notEqual(
            testDir,
            normalizedHome,
            `Refusing PI_POCKET_SSH_TEST_DIR equal to remote home (${normalizedHome})`,
        );

        // Create runFolder inside testDir before starting the session there.
        const initSession = await call("machines/realhost/sessions", {
            method: "POST",
            body: { path: testDir, title: "Real Host Init" },
        });

        assert.equal(
            initSession.status,
            200,
            `init session failed: ${JSON.stringify(initSession)}`,
        );
        const initId = (initSession.data as { id: number }).id as unknown as ConversationId;
        const baseEnv = app.envFor(initId);

        cleanupEnv = baseEnv;

        const mkRes = await baseEnv.createDir(runFolder, { recursive: true }, BACKGROUND_CONTEXT);

        assert.equal(mkRes.ok, true, `createDir ${runFolder} failed`);

        let loginShell = "";
        const shellRes = await baseEnv.exec(
            'printf "%s" "${SHELL:-unknown}"',
            { onOutput: (chunk) => (loginShell += chunk) },
            BACKGROUND_CONTEXT,
        );

        assert.equal(shellRes.ok, true);
        console.log(
            `[real-host] platform=${testData.platform} arch=${testData.arch} home=${testData.home} shell=${loginShell.trim()}`,
        );

        // 4. Session flow with scripted model: write, read, edit, bash.
        const started = await call("machines/realhost/sessions", {
            method: "POST",
            body: { path: runFolder, title: "Real Host Flow" },
        });

        assert.equal(started.status, 200);
        const sessionId = (started.data as { id: number }).id as unknown as ConversationId;

        app.config.lastModel ??= {
            provider: "faux",
            modelId: "faux-1",
            thinkingLevel: "off",
        };
        await app.commands.configure(sessionId, ownerUser, {
            model: { provider: "faux", modelId: "faux-1" },
            thinkingLevel: "off",
        });

        await say(
            app,
            sessionId,
            `CALL:write:${JSON.stringify({ path: "hello.txt", content: "initial remote text\n" })}`,
        );
        assert.equal(toolResults.at(-1)?.isError, false);

        await say(app, sessionId, `CALL:read:${JSON.stringify({ path: "hello.txt" })}`);
        assert.equal(toolResults.at(-1)?.isError, false);
        assert.ok(toolResults.at(-1)?.text.includes("initial remote text"));

        await say(
            app,
            sessionId,
            `CALL:edit:${JSON.stringify({ path: "hello.txt", oldText: "initial", newText: "updated" })}`,
        );
        assert.equal(toolResults.at(-1)?.isError, false);

        await say(app, sessionId, `CALL:bash:${JSON.stringify({ command: "cat hello.txt" })}`);
        assert.equal(toolResults.at(-1)?.isError, false);
        assert.ok(toolResults.at(-1)?.text.includes("updated remote text"));

        // 5. Rule 11: hostile filenames with the machine's real login shell.
        const runEnv = app.envFor(sessionId);
        const hostileNames = [
            "$(touch pwned)'\"; x",
            "line1\nline2.txt",
            "-rf.txt",
            "%h.txt",
            "`touch pwned`.txt",
        ];

        console.log(`[real-host] rule 11 hostile filenames on shell=${loginShell.trim()}`);

        for (let i = 0; i < hostileNames.length; i += 1) {
            const name = hostileNames[i]!;
            const filePath = posix.join(runFolder, name);
            const renamedPath = posix.join(runFolder, `renamed-${i}-${name}`);
            const body = `payload-${i}`;

            const w = await runEnv.writeFile(filePath, body, BACKGROUND_CONTEXT);

            assert.equal(w.ok, true, `write failed for ${JSON.stringify(name)}`);
            const r = await runEnv.readTextFile(filePath, BACKGROUND_CONTEXT);

            assert.equal(r.ok, true, `read failed for ${JSON.stringify(name)}`);
            assert.equal(r.value, body);
            const mv = await runEnv.renameFile(filePath, renamedPath, BACKGROUND_CONTEXT);

            assert.equal(mv.ok, true, `rename failed for ${JSON.stringify(name)}`);
            const rm = await runEnv.remove(renamedPath, { force: true }, BACKGROUND_CONTEXT);

            assert.equal(rm.ok, true, `remove failed for ${JSON.stringify(name)}`);
        }

        const pwnedExists = await runEnv.exists(posix.join(runFolder, "pwned"), BACKGROUND_CONTEXT);

        assert.equal(pwnedExists.ok, true);
        assert.equal(pwnedExists.value, false, "hostile filenames must never execute shell code");

        // 6. Quiet limit stops a silent remote command promptly.
        {
            const quietEnv = withQuietLimit(runEnv, () => 1_500);
            const t0 = Date.now();
            const quietRes = await quietEnv.exec("sleep 30", {}, BACKGROUND_CONTEXT);
            const elapsed = Date.now() - t0;

            assert.equal(quietRes.ok, false, "silent command must trip quiet limit");
            assert.ok(elapsed < 10_000, `quiet limit took too long: ${elapsed} ms`);
        }

        // 7. Killed local ssh: remote process group must be gone within 35 s (checked via a second connection).
        const knownHostsFile = join(dataDir, "x.pocket-remote", "known_hosts");
        const probeDir = join(root, "real-host-probe");

        mkdirSync(probeDir, { recursive: true, mode: 0o700 });
        probeConnections = new MachineConnections({
            machines: [
                {
                    id: "realhost",
                    host: hostEnv,
                    port,
                    user,
                    identityFile: keyPath,
                },
            ],
            configFile: join(probeDir, "ssh_config"),
            knownHostsFile,
        });

        const probeEnv = probeConnections.env("realhost", runFolder);
        const killMarker = `pocket_realhost_kill_${Date.now()}`;
        const runningBash = say(
            app,
            sessionId,
            `CALL:bash:${JSON.stringify({ command: `sleep 60; echo ${killMarker}` })}`,
        );

        const isMarkerRunning = async (): Promise<boolean> => {
            const check = await probeEnv.exec(["pgrep", "-f", killMarker], {}, BACKGROUND_CONTEXT);

            return check.ok && check.value.exitCode === 0;
        };

        await until(isMarkerRunning, "remote marker process started", 15_000);

        for (const pid of readPids(pidFile)) {
            try {
                process.kill(pid, "SIGKILL");
            } catch {
                // Already exited.
            }
        }

        await runningBash;
        assert.equal(
            toolResults.at(-1)?.isError,
            true,
            "bash cut off by killed ssh must report an error",
        );

        await until(
            async () => !(await isMarkerRunning()),
            "remote process reaped within 35 s",
            35_000,
        );

        // 8. Optional manual sleep test (dead link).
        if (manualSleep) {
            console.log("[real-host] put the machine to sleep now (waiting up to 120 s)...");
            const sleepCall = say(
                app,
                sessionId,
                `CALL:bash:${JSON.stringify({ command: "sleep 180" })}`,
            );
            const dropDeadline = Date.now() + 120_000;

            await Promise.race([
                sleepCall,
                new Promise<never>((_, reject) => {
                    const timer = setTimeout(
                        () => reject(new Error("Timed out waiting 120 s for link drop")),
                        Math.max(1_000, dropDeadline - Date.now()),
                    );

                    timer.unref();
                }),
            ]);

            assert.equal(toolResults.at(-1)?.isError, true, "sleeping host command must fail");

            const tNext = Date.now();

            await say(app, sessionId, `CALL:bash:${JSON.stringify({ command: "echo awake" })}`);
            const nextElapsed = Date.now() - tNext;

            assert.equal(toolResults.at(-1)?.isError, true, "call while sleeping must fail");
            assert.ok(
                nextElapsed < 20_000,
                `rule 27: call against sleeping host must fail within 20 s, took ${nextElapsed} ms`,
            );
        }
    } finally {
        if (cleanupEnv !== undefined) {
            await cleanupEnv
                .remove(runFolder, { recursive: true, force: true }, BACKGROUND_CONTEXT)
                .catch(() => {});
        }

        console.log(
            `[real-host] Cleaned up ${runFolder}. Note: the pi-env daemon remains under ~/.pi/mobile/tools/ on ${hostEnv} (not removed by this test).`,
        );
        probeConnections?.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await app.close();
        delete scope[seamKey];
    }
});
