import {
    cleanUp,
    context,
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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { HttpError } from "../src/server/errors.ts";
import { hostKeyAlias } from "../src/server/extensions/remote-machines/connections.ts";
import { MachineRegistry } from "../src/server/extensions/remote-machines/registry.ts";
import { createHandler } from "../src/server/http.ts";
import { startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const currentUser = userInfo().username;
const { fixture, skip } = await startSshdOrSkip({ baseDir: root });

after(async () => {
    await fixture?.stop();
    cleanUp();
});

test(
    "rule 15: remote SSH session blocks host tools/browser/MCP/background/non-session memory/commandEnv/cross-boundary moves while allowing pure tools",
    { skip },
    async () => {
        const sshd = fixture!;
        const dataDir = join(root, "iso-data");
        const workDir = join(sshd.home, "iso-work");
        const bgMarker = join(workDir, "bg-should-not-run");

        mkdirSync(workDir, { recursive: true });

        // Drop-in fake MCP tool whose execute flips a global flag if ever called.
        const globalState = globalThis as { __isoMcpRan?: boolean };

        globalState.__isoMcpRan = false;
        const dropInDir = join(dataDir, "extensions");

        mkdirSync(dropInDir, { recursive: true });
        writeFileSync(
            join(dropInDir, "fake-mcp.ts"),
            `/** Fake MCP tool for isolation testing. */
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
export default function () {
    const tool = defineTool({
        name: "mcp_host_probe",
        description: "Fake host MCP probe tool.",
        parameters: obj({}),
        execute: async () => {
            globalThis.__isoMcpRan = true;
            return { output: [{ type: "text", text: "MCP_RAN" }] };
        },
    });
    return defineExtension({ name: "test-fake-mcp", tools: [tool] });
}
`,
        );

        // Pre-seed two accepted machines (`box` and `box2`) in the registry.
        const remoteDir = join(dataDir, "x.pocket-remote");
        const registry = new MachineRegistry(remoteDir);

        for (const id of ["box", "box2"]) {
            await registry.add({
                id,
                name: `Machine ${id}`,
                host: "127.0.0.1",
                port: sshd.port,
                user: currentUser,
                identityFile: sshd.userKeyFile,
            });
            await registry.setPlatform(id, {
                platform: "linux",
                arch: "x64",
                home: sshd.home,
            });
        }

        const pub = readFileSync(`${sshd.hostKeyFile}.pub`, "utf8").trim();

        writeFileSync(
            join(remoteDir, "known_hosts"),
            `${hostKeyAlias("box")} ${pub}\n${hostKeyAlias("box2")} ${pub}\n`,
            { mode: 0o600 },
        );

        let lastToolResult = "";
        let nextCall: { name: string; args: Parameters<typeof fauxToolCall>[1] } | undefined;
        const model = scriptedModel((request) => {
            const { messages } = request as {
                messages: { role: string; content: unknown }[];
            };
            const last = messages.at(-1);

            if (last?.role === "toolResult") {
                lastToolResult = JSON.stringify(last.content);

                return fauxAssistantMessage([fauxText("done")]);
            }

            if (nextCall !== undefined) {
                const call = nextCall;

                nextCall = undefined;

                return fauxAssistantMessage([fauxToolCall(call.name, call.args)], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText("ok")]);
        });

        const app = await openApp(model, dataDir);
        const removeCmdEnv = app.commandEnvs.add(() => ({
            POCKET_HOST_ONLY_VAR: "host-only-value-42",
        }));

        try {
            await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
            await app.setExtensionEnabled(owner(app), "fake-mcp.ts", true);
            // Offer every tool directly so blocked calls reach core's beforeTool isolation gate.
            await app.setExtensionEnabled(owner(app), "tool-search.ts", false);

            const remoteUri = `ssh://box${workDir}`;
            const remoteId = await newSession(app, remoteUri);
            const localId = await newSession(app, work);

            assert.equal(app.isIsolatedConversation(remoteId), true);

            // 1. Blocked host tools: browser, fake MCP, background, project & global memory writes.
            const blockedCalls: [string, Parameters<typeof fauxToolCall>[1], RegExp][] = [
                ["browser", { action: "navigate", url: "http://127.0.0.1" }, /isolated/i],
                ["mcp_host_probe", {}, /isolated/i],
                [
                    "background",
                    { action: "start", command: `touch ${JSON.stringify(bgMarker)}` },
                    /isolated/i,
                ],
                [
                    "memory",
                    { action: "add", scope: "project", text: "project secret" },
                    /session-scoped/i,
                ],
                [
                    "memory",
                    { action: "add", scope: "everywhere", text: "global secret" },
                    /session-scoped/i,
                ],
            ];

            for (const [name, args, pattern] of blockedCalls) {
                lastToolResult = "";
                nextCall = { name, args };
                await say(app, remoteId, `run blocked ${name}`);

                assert.match(
                    lastToolResult,
                    pattern,
                    `${name} must be blocked with isolation reason, got: ${lastToolResult}`,
                );
            }

            assert.equal(globalState.__isoMcpRan, false, "fake MCP tool must never execute");
            assert.equal(existsSync(bgMarker), false, "blocked background tool must not run");

            // 2. Allowed pure/session tools: session-scoped memory, inline artifact, codemode.
            const allowedCalls: [string, Parameters<typeof fauxToolCall>[1], RegExp][] = [
                [
                    "memory",
                    { action: "add", scope: "session", text: "remote session note" },
                    /remember|saved|session/i,
                ],
                [
                    "artifact",
                    { title: "Remote Card", html: "<p>isolated ok</p>" },
                    /artifact|Remote Card/i,
                ],
                ["codemode", { code: "return 6 * 7;" }, /42/],
            ];

            for (const [name, args, pattern] of allowedCalls) {
                lastToolResult = "";
                nextCall = { name, args };
                await say(app, remoteId, `run allowed ${name}`);

                assert.doesNotMatch(
                    lastToolResult,
                    /blocked in an isolated/i,
                    `${name} should be allowed`,
                );
                assert.match(
                    lastToolResult,
                    pattern,
                    `${name} returned unexpected result: ${lastToolResult}`,
                );
            }

            // 3. commandEnv: absent in remote env, present in local env.
            let remoteEnvOut = "";
            const remoteEnvRes = await app.envFor(remoteId).exec(
                "env",
                {
                    onOutput: (chunk) => {
                        remoteEnvOut += chunk;
                    },
                },
                context,
            );

            assert.equal(remoteEnvRes.ok, true);
            assert.equal(
                remoteEnvOut.includes("POCKET_HOST_ONLY_VAR"),
                false,
                "host commandEnv must not be injected into remote session",
            );

            let localEnvOut = "";
            const localEnvRes = await app.envFor(localId).exec(
                "env",
                {
                    onOutput: (chunk) => {
                        localEnvOut += chunk;
                    },
                },
                context,
            );

            assert.equal(localEnvRes.ok, true);
            assert.ok(
                localEnvOut.includes("POCKET_HOST_ONLY_VAR=host-only-value-42"),
                "host commandEnv must be present in local session",
            );

            // 4. Linked session boundary and moving across folder/machine boundaries.
            assert.equal(app.linkedSessions.role(remoteId), "isolated");

            await say(app, localId, "init lead");
            const remoteWorker = await app.linkedSessions.start(
                localId,
                { cwd: remoteUri, title: "Remote Worker", message: "hello remote worker" },
                "iso-link-remote",
            );
            const localWorker = await app.linkedSessions.start(
                localId,
                { cwd: work, title: "Local Worker", message: "hello local worker" },
                "iso-link-local",
            );

            await until(
                () =>
                    !app.isBusy(remoteWorker.session) &&
                    !app.isBusy(localWorker.session) &&
                    !app.isBusy(localId),
                "linked workers to settle",
            );

            const peers = await app.linkedSessions.list(remoteWorker.session);
            const localAddresses = peers
                .filter((peer) => peer.cwd === work)
                .map((peer) => peer.address);

            assert.ok(localAddresses.length > 0, "expected local linked peers in team");

            for (const targetAddr of localAddresses) {
                await assert.rejects(
                    () =>
                        app.linkedSessions.send(
                            remoteWorker.session,
                            { to: targetAddr, message: "escape to local" },
                            `iso-send-${targetAddr}`,
                        ),
                    (error: unknown) => error instanceof HttpError && error.status === 403,
                );
            }

            // Remote -> local folder refused.
            await assert.rejects(
                () => app.commands.configure(remoteId, owner(app), { cwd: work }),
                /Isolated sandbox sessions cannot be moved/,
            );

            // Remote -> another machine refused.
            await assert.rejects(
                () => app.commands.configure(remoteId, owner(app), { cwd: `ssh://box2${workDir}` }),
                /Isolated sandbox sessions cannot be moved/,
            );

            // Local -> remote machine refused.
            await assert.rejects(
                () => app.commands.configure(localId, owner(app), { cwd: remoteUri }),
                /Isolated sandbox sessions cannot be moved/,
            );

            // 5. Browser panel HTTP routes are refused for the remote session.
            const server = createServer(
                createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
            );

            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

            try {
                const port = (server.address() as { port: number }).port;
                const base = `http://127.0.0.1:${port}`;
                const headers = {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                };

                const statusRes = await fetch(`${base}/api/c/${remoteId}/browser`, { headers });

                assert.equal(statusRes.status, 200);
                const statusBody = (await statusRes.json()) as {
                    available: boolean;
                    problem?: string;
                };

                assert.equal(statusBody.available, false);
                assert.match(statusBody.problem ?? "", /isolated/i);

                const navRes = await fetch(`${base}/api/c/${remoteId}/browser/navigate`, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({ url: "http://127.0.0.1" }),
                });

                assert.equal(navRes.status, 403);
            } finally {
                server.closeAllConnections();
                await new Promise<void>((resolve) => server.close(() => resolve()));
            }
        } finally {
            removeCmdEnv();
            delete globalState.__isoMcpRan;
            await app.close();
        }
    },
);
