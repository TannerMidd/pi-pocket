import {
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    hostKeyAlias,
    MachineConnections,
} from "../src/server/extensions/remote-machines/connections.ts";
import { MachineRegistry } from "../src/server/extensions/remote-machines/registry.ts";
import { createHandler } from "../src/server/http.ts";
import { findExecutable, posixShellSkipReason, startSshdOrSkip, stubSsh } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const currentUser = userInfo().username;
const { fixture, skip } = await startSshdOrSkip({ baseDir: root });
const posixSkip = posixShellSkipReason();

const HOSTILE_NAMES = [
    "$(touch pwned)'\"; x",
    "line1\nline2",
    "-rf --help",
    "host-%h-file",
    "`touch pwned`",
];

after(async () => {
    await fixture?.stop();
    cleanUp();
});

function hasFileNamed(dir: string, targetName: string): boolean {
    if (!existsSync(dir)) {
        return false;
    }

    for (const entry of readdirSync(dir)) {
        if (entry === targetName) {
            return true;
        }

        const full = join(dir, entry);

        try {
            if (statSync(full).isDirectory() && hasFileNamed(full, targetName)) {
                return true;
            }
        } catch {
            // Skip unreadable entries.
        }
    }

    return false;
}

test(
    "rule 11: hostile file and folder names are written, read, edited, renamed, listed via folders route, and deleted without shell execution",
    { skip },
    async () => {
        const sshd = fixture!;
        const dataDir = join(root, "names-data");
        const workDir = join(sshd.home, "names-work");
        const remoteDir = join(dataDir, "x.pocket-remote");
        const registry = new MachineRegistry(remoteDir);

        mkdirSync(workDir, { recursive: true });
        await registry.add({
            id: "box",
            name: "Names Box",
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

        let pendingCalls: { name: string; args: Parameters<typeof fauxToolCall>[1] }[] = [];
        const seenResults: string[] = [];
        const model = scriptedModel((request) => {
            const { messages } = request as {
                messages: { role: string; content: unknown }[];
            };
            const last = messages.at(-1);

            if (last?.role === "toolResult") {
                seenResults.push(JSON.stringify(last.content));
            }

            if (pendingCalls.length > 0) {
                const next = pendingCalls.shift()!;

                return fauxAssistantMessage([fauxToolCall(next.name, next.args)], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText("done")]);
        });

        const app = await openApp(model, dataDir);
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

        try {
            await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
            const sessionId = await newSession(app, `ssh://box${workDir}`);
            const env = app.envFor(sessionId);

            // 1. Write, read, rename, read back, and delete every hostile filename through ExecutionEnv.
            for (const name of HOSTILE_NAMES) {
                const renamed = `renamed-${name}`;
                const content = `payload for ${name}\n`;

                assert.equal(
                    (await env.writeFile(name, content, context)).ok,
                    true,
                    `write ${JSON.stringify(name)}`,
                );

                const read1 = await env.readTextFile(name, context);

                assert.equal(read1.ok, true);
                assert.equal(read1.value, content);

                assert.equal(
                    (await env.renameFile(name, renamed, context)).ok,
                    true,
                    `rename ${JSON.stringify(name)}`,
                );

                const read2 = await env.readTextFile(renamed, context);

                assert.equal(read2.ok, true);
                assert.equal(read2.value, content);

                assert.equal(
                    (await env.remove(renamed, undefined, context)).ok,
                    true,
                    `remove ${JSON.stringify(renamed)}`,
                );
                assert.equal(
                    (await env.exists(renamed, context)).ok &&
                        (await env.exists(renamed, context)).valueOf() !== null,
                    true,
                );

                const afterRm = await env.exists(renamed, context);

                assert.equal(afterRm.ok, true);
                assert.equal(afterRm.value, false);
            }

            // 2. Write, read, edit via session tools for hostile filenames.
            for (const name of HOSTILE_NAMES) {
                seenResults.length = 0;
                pendingCalls = [
                    { name: "write", args: { path: name, content: "initial-line\n" } },
                    { name: "read", args: { path: name } },
                    {
                        name: "edit",
                        args: {
                            path: name,
                            edits: [{ oldText: "initial-line", newText: "edited-line" }],
                        },
                    },
                    { name: "read", args: { path: name } },
                ];
                await say(app, sessionId, `tools on ${JSON.stringify(name)}`);
                assert.ok(
                    seenResults.some((text) => text.includes("edited-line")),
                    `expected edited content for ${JSON.stringify(name)}, saw ${seenResults.join(" | ")}`,
                );
                assert.equal((await env.remove(name, undefined, context)).ok, true);
            }

            // 3. Hostile folder listed through GET /api/x/remote-machines/machines/box/folders.
            const hostileFolder = "$(touch pwned)'\"; dir";

            assert.equal(
                (await env.createDir(hostileFolder, { recursive: true }, context)).ok,
                true,
            );

            const port = (server.address() as { port: number }).port;
            const res = await fetch(
                `http://127.0.0.1:${port}/api/x/remote-machines/machines/box/folders?path=${encodeURIComponent(workDir)}`,
                {
                    headers: {
                        authorization: `Bearer ${app.config.ownerToken}`,
                        "x-pocket": "1",
                    },
                },
            );

            assert.equal(res.status, 200);
            const body = (await res.json()) as { folders: { name: string }[] };

            assert.ok(
                body.folders.some((entry) => entry.name === hostileFolder),
                `expected hostile folder in listing: ${JSON.stringify(body.folders)}`,
            );

            assert.equal(
                hasFileNamed(sshd.home, "pwned"),
                false,
                "pwned must never be created under remote home",
            );
            assert.equal(
                hasFileNamed(workDir, "pwned"),
                false,
                "pwned must never be created under workDir",
            );
        } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await app.close();
        }
    },
);

for (const shellName of ["sh", "bash", "zsh", "fish"] as const) {
    const shellBin = findExecutable(shellName);
    const shellSkip =
        posixSkip ?? (shellBin === undefined ? `${shellName} not found on PATH` : undefined);

    test(
        `rule 11 (shell=${shellName}): hostile filename write/read/rename/delete runs cleanly without spawning pwned`,
        { skip: shellSkip },
        async () => {
            const dir = join(root, `shell-${shellName}`);
            const workDir = join(dir, "work");
            const stubHome = join(dir, "home");

            mkdirSync(workDir, { recursive: true });

            const stub = stubSsh(dir, stubHome, { shell: shellBin! });
            const connections = new MachineConnections({
                configFile: join(dir, "ssh_config"),
                knownHostsFile: join(dir, "known_hosts"),
                ssh: stub,
                machines: [{ id: "stubbox", host: "127.0.0.1" }],
            });

            try {
                const env = connections.env("stubbox", workDir);
                const hostile = "$(touch pwned)'\"; x";
                const renamed = "$(touch pwned)'\"; y";

                assert.equal((await env.writeFile(hostile, "safe-data\n", context)).ok, true);

                const readRes = await env.readTextFile(hostile, context);

                assert.equal(readRes.ok, true);
                assert.equal(readRes.value, "safe-data\n");

                assert.equal((await env.renameFile(hostile, renamed, context)).ok, true);
                assert.equal((await env.remove(renamed, undefined, context)).ok, true);

                assert.equal(hasFileNamed(dir, "pwned"), false);
            } finally {
                connections.close();
            }
        },
    );
}

test(
    "rule 11 (shell=PowerShell): hostile filename operations",
    { skip: "needs a Windows remote (the opt-in real-host run)" },
    () => {},
);

test(
    "rule 11 (shell=cmd): hostile filename operations",
    { skip: "needs a Windows remote (the opt-in real-host run)" },
    () => {},
);

test("rule 11 (static check): remote-machines module never interpolates paths or names into remote exec strings", () => {
    const extRoot = join(process.cwd(), "src/server/extensions");
    const moduleDir = join(extRoot, "remote-machines");
    const files = [
        join(extRoot, "remote-machines.ts"),
        ...readdirSync(moduleDir)
            .filter((name) => name.endsWith(".ts"))
            .map((name) => join(moduleDir, name)),
    ];

    // Pattern that catches interpolated or concatenated exec(...) calls.
    const interpolatedExec = /\.exec\s*\(\s*(?:`[^`]*\$\{|[^,)]*\+)/;
    const anyEnvExec = /\b(?:env|provider\.env\([^)]*\))\.exec\s*\(/;

    // Self-test: ensure the static detector catches a synthetic violation.
    assert.match("await env.exec(`ls ${folder}`)", interpolatedExec);
    assert.match('await env.exec("ls " + folder)', interpolatedExec);
    assert.match("await env.exec(`ls ${folder}`)", anyEnvExec);

    for (const file of files) {
        const source = readFileSync(file, "utf8");

        assert.doesNotMatch(
            source,
            interpolatedExec,
            `${file} must never pass interpolated/concatenated strings to .exec()`,
        );
        assert.doesNotMatch(
            source,
            anyEnvExec,
            `${file} must use ExecutionEnv file methods rather than env.exec()`,
        );
    }
});
