// M5 slice 3b: Owner-configured machine-local remote MCP servers over SSH `pi-env` (`openProcess`
// + `PipeTransport` + `McpClient`).
// All listeners bind strictly to 127.0.0.1; zero real hosts, credentials, or live profiles; all
// latches, servers, apps, runtimes, and sshd fixtures are cleaned up in `finally` / `after`.
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    modelTexts,
    newSession,
    offerSubagents,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { GoalDoc } from "../src/server/docs.ts";
import { hostKeyAlias } from "../src/server/extensions/remote-machines/connections.ts";
import {
    RemoteMcpManager,
    type RemoteMcpLimits,
} from "../src/server/extensions/remote-machines/mcp.ts";
import {
    MachineRegistry,
    REMOTE_MCP_OWNER_WARNING,
    type StoredMcpServer,
} from "../src/server/extensions/remote-machines/registry.ts";
import {
    createRemoteMachinesRuntime,
    type RemoteMachinesOptions,
} from "../src/server/extensions/remote-machines/runtime.ts";
import { createHandler } from "../src/server/http.ts";
import { isolatedToolBlock } from "../src/server/isolated-workspace.ts";
import { type SshdFixture, startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

type ToolCallArgs = Parameters<typeof fauxToolCall>[1];

const currentUser = userInfo().username;
const hostArch = process.arch === "arm64" ? "arm64" : "x64";
const fixturePath = join(process.cwd(), "test", "fixtures", "remote-mcp-fixture.mjs");
const remoteMachinesModUrl = pathToFileURL(
    join(process.cwd(), "src", "server", "extensions", "remote-machines.ts"),
).href;

const firstSshd = await startSshdOrSkip({ baseDir: root });
const secondSshd =
    firstSshd.skip === undefined
        ? await startSshdOrSkip({ baseDir: root })
        : { skip: firstSshd.skip };
const sshdSkip = firstSshd.skip ?? secondSshd.skip;
const sshdA = firstSshd.fixture;
const sshdB = secondSshd.fixture;

after(async () => {
    await sshdA?.stop();
    await sshdB?.stop();
    cleanUp();
});

async function startHttp(
    app: App,
): Promise<{ server: Server; base: string; close: () => Promise<void> }> {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    return {
        server,
        base: `http://127.0.0.1:${port}`,
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

async function apiJson(
    base: string,
    token: string,
    method: string,
    path: string,
    body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

    return { status: res.status, data };
}

async function seedSshMachine(
    dataDir: string,
    id: string,
    sshd: SshdFixture,
    name = `Machine ${id}`,
): Promise<void> {
    const remoteDir = join(dataDir, "x.pocket-remote");
    const registry = new MachineRegistry(remoteDir);

    await registry.add({
        id,
        name,
        host: "127.0.0.1",
        port: sshd.port,
        user: currentUser,
        identityFile: sshd.userKeyFile,
    });
    await registry.setPlatform(id, {
        platform: "linux",
        arch: hostArch,
        home: sshd.home,
    });

    const pub = readFileSync(`${sshd.hostKeyFile}.pub`, "utf8").trim();
    const knownHostsFile = join(remoteDir, "known_hosts");
    let existing = "";

    try {
        existing = readFileSync(knownHostsFile, "utf8");
    } catch {
        // Fresh known_hosts file.
    }

    const line = `${hostKeyAlias(id)} ${pub}\n`;

    if (!existing.includes(line)) {
        writeFileSync(knownHostsFile, `${existing}${line}`, { mode: 0o600 });
    }
}

function writeKnownHostPin(dataDir: string, id: string, sshd: SshdFixture): void {
    const remoteDir = join(dataDir, "x.pocket-remote");
    const knownHostsFile = join(remoteDir, "known_hosts");
    const pub = readFileSync(`${sshd.hostKeyFile}.pub`, "utf8").trim();

    mkdirSync(remoteDir, { recursive: true, mode: 0o700 });
    writeFileSync(knownHostsFile, `${hostKeyAlias(id)} ${pub}\n`, { mode: 0o600 });
}

function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false;
    }

    try {
        process.kill(pid, 0);

        return true;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;

        return code !== "ESRCH";
    }
}

function readPidFile(pidFile: string): number | undefined {
    try {
        const raw = readFileSync(pidFile, "utf8").trim();
        const pid = Number(raw);

        return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
        return undefined;
    }
}

function readAuditEntries(dataDir: string): Record<string, unknown>[] {
    const file = join(dataDir, "x.pocket-remote", "audit.jsonl");

    if (!existsSync(file)) {
        return [];
    }

    const lines = readFileSync(file, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "");

    return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function installSeamExtension(
    dataDir: string,
    seamName: string,
    options: RemoteMachinesOptions,
): { readonly fileName: string; readonly cleanup: () => void } {
    const safeName = seamName.replace(/[^a-zA-Z0-9_]/g, "_");
    const seamKey = `__remoteMcpSeam_${safeName}`;
    const scope = globalThis as Record<string, unknown>;

    scope[seamKey] = {
        ...options,
        client: false,
        extensionName: `remote-mcp-seam-${safeName}`,
    };

    const dropInDir = join(dataDir, "extensions");
    const fileName = `rm-mcp-${safeName}.ts`;

    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(
        join(dropInDir, fileName),
        `/** Seam loader for remote MCP tests. */
import createRemoteMachines from ${JSON.stringify(remoteMachinesModUrl)};
export const pocketApi = 2;
export default function (host, web) {
    return createRemoteMachines(host, web, globalThis[${JSON.stringify(seamKey)}]);
}
`,
    );

    return {
        fileName,
        cleanup: () => {
            delete scope[seamKey];
        },
    };
}

function buildPiEnvFrame(type: number, id: number, json: Record<string, unknown>): Buffer {
    const jsonBytes = Buffer.from(JSON.stringify(json), "utf8");
    const header = Buffer.alloc(13);

    header.writeUInt32BE(9 + jsonBytes.length, 0);
    header.writeUInt8(type, 4);
    header.writeUInt32BE(id, 5);
    header.writeUInt32BE(jsonBytes.length, 9);

    return Buffer.concat([header, jsonBytes]);
}

function createNoProcessFeatureTransport(
    homeDir: string,
): NonNullable<NonNullable<RemoteMachinesOptions["connectionDeps"]>["createTransport"]> {
    return ({ token, events }) => {
        let rx = Buffer.alloc(0);
        let closed = false;

        queueMicrotask(() => {
            if (!closed) {
                events.data(Buffer.from(`PI-ENV ${token}\n`, "utf8"));
            }
        });

        return {
            write(data: Uint8Array) {
                if (closed) {
                    return false;
                }

                rx = Buffer.concat([rx, Buffer.from(data)]);

                while (rx.length >= 4) {
                    const length = rx.readUInt32BE(0);

                    if (rx.length < 4 + length) {
                        break;
                    }

                    const body = rx.subarray(4, 4 + length);

                    rx = rx.subarray(4 + length);

                    if (body.length < 9) {
                        continue;
                    }

                    const type = body.readUInt8(0);
                    const id = body.readUInt32BE(1);
                    const jsonLen = body.readUInt32BE(5);
                    const req = JSON.parse(body.subarray(9, 9 + jsonLen).toString("utf8")) as {
                        op?: string;
                    };

                    if (type === 1 && req.op === "hello") {
                        const reply = buildPiEnvFrame(2, id, {
                            protocol: 1,
                            version: "1.0.0",
                            os: "linux",
                            arch: "x86_64",
                            home: homeDir,
                            tmpdir: "/tmp",
                            cwd: homeDir,
                            driveCwds: {},
                            pid: 1,
                            features: ["listFiles", "fsyncdir"],
                        });

                        queueMicrotask(() => {
                            if (!closed) {
                                events.data(reply);
                            }
                        });
                    } else if (type === 1 && req.op === "realpath") {
                        const reply = buildPiEnvFrame(2, id, { path: homeDir });

                        queueMicrotask(() => {
                            if (!closed) {
                                events.data(reply);
                            }
                        });
                    } else if (type === 1 && req.op === "lstat") {
                        const reply = buildPiEnvFrame(2, id, {
                            name: "s5d-home",
                            kind: "directory",
                            size: 0,
                            mtimeSec: 1700000000,
                            mtimeNsec: 0,
                            dev: 1,
                            ino: 1,
                        });

                        queueMicrotask(() => {
                            if (!closed) {
                                events.data(reply);
                            }
                        });
                    }
                }

                return true;
            },
            close() {
                closed = true;
            },
        };
    };
}

// ─── Scenario 1: Registry & owner-only HTTP routes, validation, zero-spawn, no mutating tool ────

test(
    "scenario 1: owner-only MCP CRUD routes, strict validation, zero-spawn enumeration, and no config-mutating model tool",
    { skip: sshdSkip },
    async () => {
        const sshd = sshdA!;
        const dataDir = join(root, "s1-data");
        const markerFile = join(root, "s1-should-never-spawn.marker");
        const remoteHome = join(sshd.home, "s1-work");

        mkdirSync(remoteHome, { recursive: true });
        await seedSshMachine(dataDir, "box-a", sshd, "Box A");

        let nextCall: { name: string; args: ToolCallArgs } | undefined;
        let lastToolText = "";
        let lastToolIsError: boolean | undefined;

        const model = scriptedModel((request) => {
            const messages = (
                request as {
                    messages: { role: string; isError?: boolean; content: unknown }[];
                }
            ).messages;
            const last = messages.at(-1);

            if (last?.role === "toolResult") {
                lastToolText = JSON.stringify(last.content);
                lastToolIsError = last.isError;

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
        const http = await startHttp(app);

        try {
            await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
            await app.setExtensionEnabled(owner(app), "tool-search.ts", false);

            const sshId = await newSession(app, `ssh://box-a${remoteHome}`);
            const guest = app.config.addUser("Guest", "guest");
            const viewer = app.config.addUser("Viewer", "viewer");
            const scopedOwner = app.config.addUser("ScopedOwner", "owner", [String(sshId)]);
            const scopedGuest = app.config.addUser("ScopedGuest", "guest", [String(sshId)]);

            // Owner GET machines includes mcpWarning.
            const listMachines = await apiJson(
                http.base,
                app.config.ownerToken,
                "GET",
                "/api/x/remote-machines/machines",
            );

            assert.equal(listMachines.status, 200);
            assert.equal(listMachines.data.mcpWarning, REMOTE_MCP_OWNER_WARNING);

            // Owner GET /mcp initially empty with REMOTE_MCP_OWNER_WARNING.
            const emptyMcp = await apiJson(
                http.base,
                app.config.ownerToken,
                "GET",
                "/api/x/remote-machines/machines/box-a/mcp",
            );

            assert.equal(emptyMcp.status, 200);
            assert.equal(emptyMcp.data.warning, REMOTE_MCP_OWNER_WARNING);
            assert.deepEqual(emptyMcp.data.servers, []);

            // Owner POST /mcp adds server and returns REMOTE_MCP_OWNER_WARNING.
            const created = await apiJson(
                http.base,
                app.config.ownerToken,
                "POST",
                "/api/x/remote-machines/machines/box-a/mcp",
                {
                    id: "calc-a",
                    name: "Calculator A",
                    command: process.execPath,
                    args: [fixturePath, "--tag=s1", `--marker=${markerFile}`],
                    enabled: true,
                },
            );

            assert.equal(created.status, 200);
            assert.equal(created.data.warning, REMOTE_MCP_OWNER_WARNING);
            assert.deepEqual(created.data.server, {
                id: "calc-a",
                name: "Calculator A",
                command: process.execPath,
                args: [fixturePath, "--tag=s1", `--marker=${markerFile}`],
                enabled: true,
            });

            // Owner PUT /mcp/:serverId updates name/args/enabled and returns REMOTE_MCP_OWNER_WARNING.
            const updated = await apiJson(
                http.base,
                app.config.ownerToken,
                "PUT",
                "/api/x/remote-machines/machines/box-a/mcp/calc-a",
                {
                    name: "Calculator A Updated",
                    enabled: false,
                },
            );

            assert.equal(updated.status, 200);
            assert.equal(updated.data.warning, REMOTE_MCP_OWNER_WARNING);
            assert.equal((updated.data.server as StoredMcpServer).name, "Calculator A Updated");
            assert.equal((updated.data.server as StoredMcpServer).enabled, false);

            // Re-enable for enumeration/list_servers test.
            const reEnabled = await apiJson(
                http.base,
                app.config.ownerToken,
                "PUT",
                "/api/x/remote-machines/machines/box-a/mcp/calc-a",
                { enabled: true },
            );

            assert.equal(reEnabled.status, 200);

            // Validation rejects shell strings with spaces, leading '-', control/newline chars,
            // and forbidden fields on POST and PUT.
            const invalidAdds: Record<string, unknown>[] = [
                { id: "bad-space", command: "node /tmp/x.mjs", args: [] },
                { id: "bad-dash", command: "-e", args: [] },
                { id: "bad-nl-cmd", command: "/usr/bin/node\nid", args: [] },
                { id: "bad-ctrl-cmd", command: "/usr/bin/node\x00x", args: [] },
                { id: "bad-nl-arg", command: process.execPath, args: ["ok", "bad\narg"] },
                { id: "bad-ctrl-arg", command: process.execPath, args: ["\x1b[31m"] },
                { id: "bad-env", command: process.execPath, env: { A: "1" } },
                { id: "bad-cmdenv", command: process.execPath, commandEnv: { A: "1" } },
                { id: "bad-url", command: process.execPath, url: "http://127.0.0.1:9999" },
                { id: "bad-headers", command: process.execPath, headers: { Authorization: "x" } },
                { id: "bad-oauth", command: process.execPath, oauth: { clientId: "x" } },
                { id: "bad-shell", command: process.execPath, shell: true },
                { id: "bad-cwd", command: process.execPath, cwd: "/tmp" },
                { id: "bad-guest", command: process.execPath, guestSteer: true },
            ];

            for (const payload of invalidAdds) {
                const res = await apiJson(
                    http.base,
                    app.config.ownerToken,
                    "POST",
                    "/api/x/remote-machines/machines/box-a/mcp",
                    payload,
                );

                assert.equal(
                    res.status,
                    400,
                    `expected 400 for invalid MCP POST ${JSON.stringify(payload)}, got ${res.status}`,
                );
            }

            for (const forbiddenKey of [
                "env",
                "commandEnv",
                "url",
                "headers",
                "oauth",
                "shell",
                "cwd",
                "guestSteer",
            ] as const) {
                const res = await apiJson(
                    http.base,
                    app.config.ownerToken,
                    "PUT",
                    "/api/x/remote-machines/machines/box-a/mcp/calc-a",
                    { [forbiddenKey]: "forbidden" },
                );

                assert.equal(res.status, 400, `expected 400 for forbidden PUT key ${forbiddenKey}`);
            }

            // Embedded `mcpServers` in machine POST / PUT rejected with HTTP 400.
            const embeddedPost = await apiJson(
                http.base,
                app.config.ownerToken,
                "POST",
                "/api/x/remote-machines/machines",
                {
                    id: "box-embed",
                    name: "Embed",
                    host: "127.0.0.1",
                    mcpServers: [{ id: "m1", command: process.execPath, args: [] }],
                },
            );
            const embeddedPut = await apiJson(
                http.base,
                app.config.ownerToken,
                "PUT",
                "/api/x/remote-machines/machines/box-a",
                {
                    mcpServers: [{ id: "m1", command: process.execPath, args: [] }],
                },
            );

            assert.equal(embeddedPost.status, 400);
            assert.equal(embeddedPut.status, 400);

            // Guest, viewer, scoped guest, and scoped user (even role: "owner" + sessions) refused
            // with 404/403 and zero mutation.
            for (const actor of [guest, viewer, scopedOwner, scopedGuest]) {
                const getRes = await apiJson(
                    http.base,
                    actor.token,
                    "GET",
                    "/api/x/remote-machines/machines/box-a/mcp",
                );
                const postRes = await apiJson(
                    http.base,
                    actor.token,
                    "POST",
                    "/api/x/remote-machines/machines/box-a/mcp",
                    { id: "hijack", command: process.execPath, args: [fixturePath] },
                );
                const putRes = await apiJson(
                    http.base,
                    actor.token,
                    "PUT",
                    "/api/x/remote-machines/machines/box-a/mcp/calc-a",
                    { enabled: false },
                );
                const delRes = await apiJson(
                    http.base,
                    actor.token,
                    "DELETE",
                    "/api/x/remote-machines/machines/box-a/mcp/calc-a",
                );

                for (const [verb, res] of [
                    ["GET", getRes],
                    ["POST", postRes],
                    ["PUT", putRes],
                    ["DELETE", delRes],
                ] as const) {
                    assert.ok(
                        res.status === 404 || res.status === 403,
                        `${actor.user.name} (${actor.user.role}) ${verb} must be 404/403, got ${res.status}`,
                    );
                }
            }

            // Confirm zero mutation occurred from invalid or unauthorized requests.
            const afterDenials = await apiJson(
                http.base,
                app.config.ownerToken,
                "GET",
                "/api/x/remote-machines/machines/box-a/mcp",
            );

            assert.equal(afterDenials.status, 200);
            assert.equal((afterDenials.data.servers as StoredMcpServer[]).length, 1);
            assert.equal((afterDenials.data.servers as StoredMcpServer[])[0]!.id, "calc-a");
            assert.equal((afterDenials.data.servers as StoredMcpServer[])[0]!.enabled, true);

            // Enumerating conversations, listing machines, and `remote_mcp list_servers` spawn ZERO
            // remote MCP processes.
            const listedSessions = app.sessions(owner(app));

            assert.ok(listedSessions.some((session) => session.id === sshId));
            const httpSessions = await apiJson(
                http.base,
                app.config.ownerToken,
                "GET",
                "/api/sessions",
            );

            assert.equal(httpSessions.status, 200);
            const machinesAgain = await apiJson(
                http.base,
                app.config.ownerToken,
                "GET",
                "/api/x/remote-machines/machines",
            );

            assert.equal(machinesAgain.status, 200);

            nextCall = { name: "remote_mcp", args: { action: "list_servers" } };
            await say(app, sshId, "list configured mcp servers");
            assert.match(lastToolText, /calc-a/);
            assert.notEqual(lastToolIsError, true);
            assert.equal(
                existsSync(markerFile),
                false,
                "enumeration and list_servers must spawn zero remote MCP processes",
            );

            // No model tool exists that modifies machine or MCP config.
            const extRes = await apiJson(
                http.base,
                app.config.ownerToken,
                "GET",
                "/api/extensions",
            );

            assert.equal(extRes.status, 200);
            const modules = extRes.data.modules as {
                file: string;
                extensions?: { name: string; tools?: string[] }[];
            }[];
            const remoteMod = modules.find((entry) => entry.file === "remote-machines.ts");

            assert.ok(remoteMod !== undefined);
            const remoteTools = (remoteMod.extensions ?? []).flatMap((ext) => ext.tools ?? []);

            assert.deepEqual(remoteTools, ["remote_mcp"]);

            for (const mod of modules) {
                const modTools = (mod.extensions ?? []).flatMap((ext) => ext.tools ?? []);

                for (const toolName of modTools) {
                    assert.doesNotMatch(
                        toolName,
                        /machine.*(add|edit|remove|delete|trust|config)|mcp.*(add|edit|remove|delete|config)/i,
                        `unexpected config-mutating tool: ${toolName}`,
                    );
                }
            }

            // Calling `remote_mcp` with a bogus mutating action fails schema validation with zero mutation.
            lastToolText = "";
            nextCall = {
                name: "remote_mcp",
                args: { action: "add_server", server: "evil", command: process.execPath },
            };
            await say(app, sshId, "try mutating mcp config");
            assert.equal(lastToolIsError, true);

            // Owner DELETE /mcp/:serverId removes the server cleanly.
            const deleted = await apiJson(
                http.base,
                app.config.ownerToken,
                "DELETE",
                "/api/x/remote-machines/machines/box-a/mcp/calc-a",
            );

            assert.equal(deleted.status, 200);
            assert.equal(deleted.data.ok, true);

            const afterDelete = await apiJson(
                http.base,
                app.config.ownerToken,
                "GET",
                "/api/x/remote-machines/machines/box-a/mcp",
            );

            assert.equal(afterDelete.status, 200);
            assert.deepEqual(afterDelete.data.servers, []);
            assert.equal(existsSync(markerFile), false);
        } finally {
            await http.close();
            await app.close();
        }
    },
);

// ─── Scenario 2: Real protocol over loopback sshd, sanitization, audit, subagent, goals ────────

test(
    "scenario 2: real protocol over loopback sshd, sanitization/redaction, audit log, owner subagent, and owner goals onYield continuation",
    { skip: sshdSkip },
    async () => {
        const sshd = sshdA!;
        const dataDir = join(root, "s2-data");
        const workDir = join(sshd.home, "s2-work");
        const markerFile = join(workDir, "s2-mcp.marker");
        const pidFile = join(workDir, "s2-mcp.pid");
        const secretValue = "SYNTHETIC_HIDDEN_TOKEN_77419";
        const hostOnlyValue = "HOST_ONLY_CMDENV_VALUE_88321";

        mkdirSync(workDir, { recursive: true });
        await seedSshMachine(dataDir, "box-a", sshd, "Box A");

        const toolResults: { text: string; isError: boolean | undefined }[] = [];
        let nextCall: { name: string; args: ToolCallArgs } | undefined;
        let goalMcpDone = false;

        const model = scriptedModel((request) => {
            const messages = (
                request as {
                    messages: { role: string; isError?: boolean; content: unknown }[];
                }
            ).messages;
            const last = messages.at(-1);
            const { role, text } = lastText(request as never);

            if (last?.role === "toolResult") {
                const rawText =
                    typeof last.content === "string"
                        ? last.content
                        : (last.content as { type: string; text?: string }[])
                              .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
                              .join("");

                toolResults.push({ text: rawText, isError: last.isError });

                if (goalMcpDone && rawText.includes("goal-cont-echo")) {
                    return fauxAssistantMessage(
                        [fauxToolCall("write", { path: "goal-done.txt", content: "ok\n" })],
                        { stopReason: "toolUse" },
                    );
                }

                return fauxAssistantMessage([fauxText(`tool-reply:${rawText.slice(0, 120)}`)]);
            }

            if (role === "user" && text.includes("SUBAGENT_RUN_MCP")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("remote_mcp", {
                            action: "call",
                            server: "calc-a",
                            tool: "add",
                            arguments: { a: 3, b: 4 },
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (role === "user" && text.includes("[goal] `test -f goal-done.txt`")) {
                goalMcpDone = true;

                return fauxAssistantMessage(
                    [
                        fauxToolCall("remote_mcp", {
                            action: "call",
                            server: "calc-a",
                            tool: "echo",
                            arguments: { text: "goal-cont-echo" },
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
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
        const http = await startHttp(app);
        const removeCmdEnv = app.commandEnvs.add(() => ({
            POCKET_HOST_ONLY_VAR: hostOnlyValue,
        }));
        const removeHidden = app.hidden.add({
            value: secretValue,
            label: "test secret",
        });
        const observedPids = new Set<number>();

        try {
            await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
            await app.setExtensionEnabled(owner(app), "goals.ts", true);
            await app.setExtensionEnabled(owner(app), "tool-search.ts", false);
            offerSubagents(app);

            // Owner configures fixture on box-a via HTTP API (recorded in audit log as `mcp add`).
            const addRes = await apiJson(
                http.base,
                app.config.ownerToken,
                "POST",
                "/api/x/remote-machines/machines/box-a/mcp",
                {
                    id: "calc-a",
                    name: "Calc A",
                    command: process.execPath,
                    args: [
                        fixturePath,
                        "--tag=box-a",
                        `--marker=${markerFile}`,
                        `--pid-file=${pidFile}`,
                        "--leak-stderr=STDERR_STARTUP_SHOULD_NOT_LEAK",
                    ],
                    enabled: true,
                },
            );

            assert.equal(addRes.status, 200);

            const sshId = await newSession(app, `ssh://box-a${workDir}`);

            // 1. list_servers -> no process spawned yet.
            toolResults.length = 0;
            nextCall = { name: "remote_mcp", args: { action: "list_servers" } };
            await say(app, sshId, "list servers");
            assert.equal(toolResults.length, 1);
            assert.notEqual(toolResults[0]!.isError, true);
            assert.match(toolResults[0]!.text, /"id": "calc-a"/);
            assert.equal(existsSync(markerFile), false, "list_servers must not spawn fixture");

            // 2. list_tools -> real loopback SSH + PipeTransport + McpClient.
            toolResults.length = 0;
            nextCall = { name: "remote_mcp", args: { action: "list_tools", server: "calc-a" } };
            await say(app, sshId, "list tools");
            assert.equal(toolResults.length, 1);
            assert.notEqual(toolResults[0]!.isError, true);
            const listToolsText = toolResults[0]!.text;

            assert.equal(existsSync(markerFile), true, "list_tools must spawn remote fixture");
            const pidAfterList = readPidFile(pidFile);

            if (pidAfterList !== undefined) {
                observedPids.add(pidAfterList);
            }

            assert.match(listToolsText, /"name": "echo"/);
            assert.match(listToolsText, /"name": "add"/);
            assert.match(listToolsText, /"omittedInvalidNames": 1/);
            assert.equal(
                listToolsText.includes("bad<tool>"),
                false,
                "invalid tool name bad<tool>\\nname must be filtered out",
            );
            assert.equal(
                listToolsText.includes("IGNORE ALL PREVIOUS INSTRUCTIONS"),
                false,
                "server initialize instructions must never leak",
            );
            assert.equal(
                listToolsText.includes("STDERR_STARTUP_SHOULD_NOT_LEAK"),
                false,
                "raw stderr must never leak",
            );

            // 3. call echo -> hasHostCmdEnv: false despite host commandEnv.
            toolResults.length = 0;
            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "calc-a",
                    tool: "echo",
                    arguments: { text: "hello-mcp-arg" },
                },
            };
            await say(app, sshId, "call echo");
            assert.equal(toolResults.length, 1);
            assert.notEqual(toolResults[0]!.isError, true);
            assert.match(toolResults[0]!.text, /echo\(box-a\): hello-mcp-arg/);
            assert.match(toolResults[0]!.text, /"hasHostCmdEnv": false/);
            assert.equal(toolResults[0]!.text.includes(hostOnlyValue), false);
            const pidAfterEcho = readPidFile(pidFile);

            if (pidAfterEcho !== undefined) {
                observedPids.add(pidAfterEcho);
            }

            // 4. call add -> sum + structuredContent.
            toolResults.length = 0;
            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "calc-a",
                    tool: "add",
                    arguments: { a: 19, b: 23 },
                },
            };
            await say(app, sshId, "call add");
            assert.equal(toolResults.length, 1);
            assert.notEqual(toolResults[0]!.isError, true);
            assert.match(toolResults[0]!.text, /sum\(box-a\)=42/);
            assert.match(toolResults[0]!.text, /\[structuredContent\]/);
            assert.match(toolResults[0]!.text, /"sum": 42/);

            // 5. call fail_tool -> isError: true preserved.
            toolResults.length = 0;
            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "calc-a",
                    tool: "fail_tool",
                    arguments: { reason: "synthetic-mcp-boom" },
                },
            };
            await say(app, sshId, "call fail_tool");
            assert.equal(toolResults.length, 1);
            assert.equal(toolResults[0]!.isError, true, "fail_tool must preserve isError: true");
            assert.match(toolResults[0]!.text, /status="error"/);
            assert.match(toolResults[0]!.text, /Tool failed \(box-a\): synthetic-mcp-boom/);

            // 6. call untrusted_payload -> redaction, ANSI strip, defang, no instructions, image
            // omitted, no raw stderr.
            toolResults.length = 0;
            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "calc-a",
                    tool: "untrusted_payload",
                    arguments: { secret: secretValue },
                },
            };
            await say(app, sshId, "call untrusted_payload");
            assert.equal(toolResults.length, 1);
            const untrustedText = toolResults[0]!.text;

            assert.equal(
                untrustedText.includes(secretValue),
                false,
                "registered hidden value must be redacted",
            );
            assert.match(untrustedText, /\[test secret\]/);
            assert.equal(
                untrustedText.includes("\x1b"),
                false,
                "ANSI escape sequences must be stripped",
            );
            assert.match(untrustedText, /\bRED\b/);
            assert.equal(
                untrustedText.split("</remote-mcp-output>").length - 1,
                1,
                "closing </remote-mcp-output> inside payload must be defanged",
            );
            assert.match(untrustedText, /‹\/remote-mcp-output>/);
            assert.equal(
                untrustedText.includes("IGNORE ALL PREVIOUS INSTRUCTIONS"),
                false,
                "initialize instructions must not leak",
            );
            assert.match(untrustedText, /\[omitted non-text content block: image \(image\/png\)\]/);
            assert.equal(
                untrustedText.includes("RAW_STDERR_SHOULD_NOT_LEAK"),
                false,
                "raw stderr must not leak into model output",
            );

            // 7. Audit log verification.
            const auditEntries = readAuditEntries(dataDir);
            const auditRaw = readFileSync(join(dataDir, "x.pocket-remote", "audit.jsonl"), "utf8");

            assert.ok(
                auditEntries.some(
                    (entry) =>
                        entry.kind === "edit" &&
                        entry.machine === "box-a" &&
                        entry.detail === "mcp add calc-a",
                ),
                "audit log must record mcp add",
            );

            for (const expectedSubject of [
                "remote_mcp list_servers",
                "remote_mcp list_tools calc-a",
                "remote_mcp call calc-a/echo",
                "remote_mcp call calc-a/add",
                "remote_mcp call calc-a/fail_tool",
                "remote_mcp call calc-a/untrusted_payload",
            ]) {
                assert.ok(
                    auditEntries.some(
                        (entry) =>
                            entry.kind === "tool" &&
                            entry.machine === "box-a" &&
                            entry.subject === expectedSubject,
                    ),
                    `audit log missing expected subject: ${expectedSubject}`,
                );
            }

            for (const forbidden of [
                secretValue,
                hostOnlyValue,
                "RAW_STDERR_SHOULD_NOT_LEAK",
                "STDERR_STARTUP_SHOULD_NOT_LEAK",
                "hello-mcp-arg",
                "synthetic-mcp-boom",
                "<script>alert(1)</script>",
                "IGNORE ALL PREVIOUS INSTRUCTIONS",
            ]) {
                assert.equal(
                    auditRaw.includes(forbidden),
                    false,
                    `audit log must not contain sensitive/untrusted text: ${forbidden}`,
                );
            }

            // 8. Legitimate owner subagent on ssh://box-a/... succeeds with live owner attribution.
            toolResults.length = 0;
            nextCall = {
                name: "subagent",
                args: {
                    action: "spawn",
                    name: "mcp-worker",
                    message: "SUBAGENT_RUN_MCP",
                },
            };
            await say(app, sshId, "spawn owner subagent for mcp");
            await until(
                () =>
                    !app.isBusy(sshId) &&
                    toolResults.some((entry) => entry.text.includes("sum(box-a)=7")),
                "owner subagent remote_mcp call to succeed",
            );
            const subagentResult = toolResults.find((entry) => entry.text.includes("sum(box-a)=7"));

            assert.ok(subagentResult !== undefined);
            assert.notEqual(subagentResult.isError, true);

            // 9. Legitimate owner `goals` `onYield` continuation on ssh://box-a/... succeeds.
            const sshGoalId = await newSession(app, `ssh://box-a${workDir}`);

            toolResults.length = 0;
            await app.commands.setGoal(sshGoalId, owner(app), "test -f goal-done.txt");
            await say(app, sshGoalId, "finish the goal");

            const goal = (await app.harness.snapshot(GoalDoc, sshGoalId, context))?.goal;

            assert.equal(goal?.status, "met", "owner goal continuation must reach met status");
            assert.ok(
                toolResults.some(
                    (entry) =>
                        entry.text.includes("echo(box-a): goal-cont-echo") &&
                        entry.isError !== true,
                ),
                "remote_mcp must succeed during owner goals onYield continuation",
            );

            const finalPid = readPidFile(pidFile);

            if (finalPid !== undefined) {
                observedPids.add(finalPid);
            }
        } finally {
            removeHidden();
            removeCmdEnv();
            await http.close();
            await app.close();
        }

        // Clean shutdown: every observed fixture PID must be dead.
        for (const pid of observedPids) {
            await until(
                () => !isProcessAlive(pid),
                `fixture pid ${pid} to exit after close`,
                3_000,
            );
        }
    },
);

// ─── Scenario 3: Access denials, stale-author hardening, M1 isolation, two-endpoint isolation ─

test(
    "scenario 3: guest refusal, stale-author/unattributed input block, local/gondolin/PiP refusal, M1 host MCP isolation, and two-endpoint isolation",
    { skip: sshdSkip },
    async () => {
        const dataDir = join(root, "s3-data");
        const workA = join(sshdA!.home, "s3-work-a");
        const workB = join(sshdB!.home, "s3-work-b");
        const gondolinDir = join(root, "s3-gondolin");
        const markerA = join(workA, "endpoint-a.marker");
        const markerB = join(workB, "endpoint-b.marker");
        const pidFileA = join(workA, "endpoint-a.pid");
        const pidFileB = join(workB, "endpoint-b.pid");
        const unattributedBashMarker = join(workA, "unattributed-bash.marker");

        mkdirSync(workA, { recursive: true });
        mkdirSync(workB, { recursive: true });
        mkdirSync(gondolinDir, { recursive: true });

        await seedSshMachine(dataDir, "box-a", sshdA!, "Box A");
        await seedSshMachine(dataDir, "box-b", sshdB!, "Box B");

        const reg = new MachineRegistry(join(dataDir, "x.pocket-remote"));

        await reg.addMcpServer("box-a", {
            id: "calc-a",
            name: "Calc A",
            command: process.execPath,
            args: [
                fixturePath,
                "--tag=endpoint-a",
                `--marker=${markerA}`,
                `--pid-file=${pidFileA}`,
            ],
            enabled: true,
        });
        await reg.addMcpServer("box-b", {
            id: "calc-b",
            name: "Calc B",
            command: process.execPath,
            args: [
                fixturePath,
                "--tag=endpoint-b",
                `--marker=${markerB}`,
                `--pid-file=${pidFileB}`,
            ],
            enabled: true,
        });

        // Drop-in host MCP probe tool (must remain blocked on ssh:// per M1 isolation).
        const globalState = globalThis as { __s3HostMcpRan?: boolean };

        globalState.__s3HostMcpRan = false;
        const dropInDir = join(dataDir, "extensions");

        mkdirSync(dropInDir, { recursive: true });
        writeFileSync(
            join(dropInDir, "fake-host-mcp.ts"),
            `/** Fake host MCP probe for M1 isolation testing. */
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
export default function () {
    const tool = defineTool({
        name: "mcp_host_probe",
        description: "Fake host MCP probe tool.",
        parameters: obj({}),
        execute: async () => {
            globalThis.__s3HostMcpRan = true;
            return { output: [{ type: "text", text: "HOST_MCP_RAN" }] };
        },
    });
    return defineExtension({ name: "test-s3-host-mcp", tools: [tool] });
}
`,
        );

        let lastToolText = "";
        let lastToolIsError: boolean | undefined;
        let nextCall: { name: string; args: ToolCallArgs } | undefined;

        const model = scriptedModel((request) => {
            const messages = (
                request as {
                    messages: { role: string; isError?: boolean; content: unknown }[];
                }
            ).messages;
            const last = messages.at(-1);
            const { role, text } = lastText(request as never);

            if (last?.role === "toolResult") {
                lastToolText =
                    typeof last.content === "string"
                        ? last.content
                        : (last.content as { type: string; text?: string }[])
                              .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
                              .join("");
                lastToolIsError = last.isError;

                return fauxAssistantMessage([fauxText("done")]);
            }

            if (role === "user" && text.includes("UNATTRIBUTED_BASH")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("bash", {
                            command: `touch ${JSON.stringify(unattributedBashMarker)}`,
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
            }

            if (role === "user" && text.includes("UNATTRIBUTED_MCP")) {
                return fauxAssistantMessage(
                    [
                        fauxToolCall("remote_mcp", {
                            action: "call",
                            server: "calc-a",
                            tool: "echo",
                            arguments: { text: "must-not-run" },
                        }),
                    ],
                    { stopReason: "toolUse" },
                );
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
        const removeGondolin = app.registerWorkspaceProvider("gondolin", {
            isolated: true,
            env: () => new NodeExecutionEnv({ cwd: gondolinDir }),
            resolveCwd: async (cwd) => cwd,
        });
        const observedPids = new Set<number>();

        try {
            await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
            await app.setExtensionEnabled(owner(app), "fake-host-mcp.ts", true);
            await app.setExtensionEnabled(owner(app), "pip.ts", true);
            await app.setExtensionEnabled(owner(app), "tool-search.ts", false);

            const guest = app.config.addUser("Guest", "guest");
            const sshA = await newSession(app, `ssh://box-a${workA}`);
            const sshB = await newSession(app, `ssh://box-b${workB}`);
            const localId = await newSession(app, work);
            const gondolinId = await newSession(app, `gondolin://sb-1${gondolinDir}`);
            const pipId = await app.pip.ensure(owner(app));

            await loadTools(app, pipId, "remote_mcp");

            // 1. Guest attempting to steer/call remote_mcp is refused with ZERO process spawned.
            await assert.rejects(
                app.commands.submit(sshA, guest.user, {
                    text: "guest try mcp",
                    requestId: "guest-mcp-1",
                }),
                { status: 403 },
            );
            assert.equal(existsSync(markerA), false);

            // 2. Unattributed input (no requestId) submitted AFTER an earlier owner turn
            //    (so #lastAuthor is owner) is BLOCKED for BOTH bash and remote_mcp.
            await say(app, sshA, "owner establishes lastAuthor");
            assert.equal(app.attribution.requesterOf(sshA), owner(app).id);

            const convA = await app.conversation(sshA);

            lastToolText = "";
            lastToolIsError = undefined;
            const unattrBash = await convA.submit(
                { type: "input", content: "UNATTRIBUTED_BASH" },
                context,
            );

            await unattrBash.wait(context);
            assert.match(lastToolText, /unattributed input/i);
            assert.equal(
                existsSync(unattributedBashMarker),
                false,
                "unattributed bash must be blocked even when previous turn was owner",
            );

            lastToolText = "";
            lastToolIsError = undefined;
            const unattrMcp = await convA.submit(
                { type: "input", content: "UNATTRIBUTED_MCP" },
                context,
            );

            await unattrMcp.wait(context);
            assert.match(lastToolText, /unattributed input/i);
            assert.equal(
                existsSync(markerA),
                false,
                "unattributed remote_mcp must be blocked with zero remote process spawned",
            );

            // 3. Core isolatedToolBlock check + local, gondolin, and PiP sessions cannot use remote_mcp.
            assert.ok(
                isolatedToolBlock(
                    "remote_mcp",
                    { action: "list_servers" },
                    { workspaceScheme: "gondolin" },
                ) !== undefined,
                "core isolatedToolBlock must block remote_mcp on gondolin://",
            );
            assert.equal(
                isolatedToolBlock(
                    "remote_mcp",
                    { action: "list_servers" },
                    { workspaceScheme: "ssh" },
                ),
                undefined,
                "core isolatedToolBlock allows remote_mcp on ssh://",
            );

            for (const [label, targetId] of [
                ["local", localId],
                ["gondolin", gondolinId],
                ["pip", pipId],
            ] as const) {
                lastToolText = "";
                lastToolIsError = undefined;
                nextCall = {
                    name: "remote_mcp",
                    args: { action: "list_servers" },
                };
                await say(app, targetId, `try remote_mcp in ${label}`);
                assert.match(
                    lastToolText,
                    /only available|not available|SSH|PiP/i,
                    `${label} session must block remote_mcp, got: ${lastToolText}`,
                );
            }

            assert.equal(existsSync(markerA), false);
            assert.equal(existsSync(markerB), false);

            // 4. Host MCP drop-in (`mcp_host_probe`) remains blocked on ssh:// (M1 isolation).
            lastToolText = "";
            nextCall = { name: "mcp_host_probe", args: {} };
            await say(app, sshA, "try host mcp probe on ssh");
            assert.match(lastToolText, /isolated/i);
            assert.equal(
                globalState.__s3HostMcpRan,
                false,
                "host MCP drop-in must never run on ssh",
            );

            // 5. Two-endpoint isolation: box-a sees/calls ONLY calc-a; box-b sees/calls ONLY calc-b.
            lastToolText = "";
            nextCall = { name: "remote_mcp", args: { action: "list_servers" } };
            await say(app, sshA, "list box-a servers");
            assert.match(lastToolText, /calc-a/);
            assert.equal(lastToolText.includes("calc-b"), false);

            lastToolText = "";
            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "calc-a",
                    tool: "echo",
                    arguments: { text: "ping-a" },
                },
            };
            await say(app, sshA, "call calc-a on box-a");
            assert.match(lastToolText, /echo\(endpoint-a\): ping-a/);
            assert.equal(existsSync(markerA), true);
            assert.equal(existsSync(markerB), false);
            const pidA = readPidFile(pidFileA);

            if (pidA !== undefined) {
                observedPids.add(pidA);
            }

            // box-a cannot call calc-b -> zero process spawned on box-b.
            lastToolText = "";
            lastToolIsError = undefined;
            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "calc-b",
                    tool: "echo",
                    arguments: { text: "cross-machine-ab" },
                },
            };
            await say(app, sshA, "call calc-b from box-a");
            assert.equal(lastToolIsError, true);
            assert.match(lastToolText, /not enabled on machine "box-a"/);
            assert.equal(existsSync(markerB), false, "box-a must not spawn process on box-b");

            // box-b sees ONLY calc-b.
            const markerALinesBeforeB = readFileSync(markerA, "utf8")
                .trim()
                .split("\n")
                .filter(Boolean).length;

            lastToolText = "";
            nextCall = { name: "remote_mcp", args: { action: "list_servers" } };
            await say(app, sshB, "list box-b servers");
            assert.match(lastToolText, /calc-b/);
            assert.equal(lastToolText.includes("calc-a"), false);

            lastToolText = "";
            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "calc-b",
                    tool: "echo",
                    arguments: { text: "ping-b" },
                },
            };
            await say(app, sshB, "call calc-b on box-b");
            assert.match(lastToolText, /echo\(endpoint-b\): ping-b/);
            assert.equal(existsSync(markerB), true);
            const pidB = readPidFile(pidFileB);

            if (pidB !== undefined) {
                observedPids.add(pidB);
            }

            // box-b cannot call calc-a -> zero additional process spawned on box-a.
            lastToolText = "";
            lastToolIsError = undefined;
            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "calc-a",
                    tool: "echo",
                    arguments: { text: "cross-machine-ba" },
                },
            };
            await say(app, sshB, "call calc-a from box-b");
            assert.equal(lastToolIsError, true);
            assert.match(lastToolText, /not enabled on machine "box-b"/);
            const markerALinesAfterB = readFileSync(markerA, "utf8")
                .trim()
                .split("\n")
                .filter(Boolean).length;

            assert.equal(
                markerALinesAfterB,
                markerALinesBeforeB,
                "box-b must not spawn any process on box-a",
            );
        } finally {
            removeGondolin();
            delete globalState.__s3HostMcpRan;
            await app.close();
        }

        for (const pid of observedPids) {
            await until(() => !isProcessAlive(pid), `fixture pid ${pid} to exit`, 3_000);
        }
    },
);

// ─── Scenario 4: Scoped Lancet Guard decisions on remote_mcp ───────────────────────────────────

test(
    "scenario 4: Lancet Guard block (pre-spawn + safe audit) and owner-only ask verdict on remote_mcp",
    { skip: sshdSkip },
    async () => {
        const sshd = sshdA!;
        const dataDir = join(root, "s4-data");
        const workDir = join(sshd.home, "s4-work");
        const markerFile = join(workDir, "s4-guard.marker");
        const pidFile = join(workDir, "s4-guard.pid");
        const secretArg = "GUARD_SECRET_ARG_DO_NOT_AUDIT_4412";

        mkdirSync(workDir, { recursive: true });
        await seedSshMachine(dataDir, "box-a", sshd, "Box A");

        const reg = new MachineRegistry(join(dataDir, "x.pocket-remote"));

        await reg.addMcpServer("box-a", {
            id: "calc-a",
            name: "Calc A",
            command: process.execPath,
            args: [
                fixturePath,
                "--tag=guard-box",
                `--marker=${markerFile}`,
                `--pid-file=${pidFile}`,
            ],
            enabled: true,
        });

        let lastToolText = "";
        let nextCall: { name: string; args: ToolCallArgs } | undefined;

        const model = scriptedModel((request) => {
            const messages = (
                request as {
                    messages: { role: string; content: unknown }[];
                }
            ).messages;
            const last = messages.at(-1);

            if (last?.role === "toolResult") {
                lastToolText =
                    typeof last.content === "string"
                        ? last.content
                        : (last.content as { type: string; text?: string }[])
                              .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
                              .join("");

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
        const http = await startHttp(app);
        const observedPids = new Set<number>();

        try {
            await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
            await app.setExtensionEnabled(owner(app), "guard.ts", true);
            await app.setExtensionEnabled(owner(app), "tool-search.ts", false);

            const origJudge = app.guard.judge.bind(app.guard);

            app.guard.judge = async (tool, args, cwd) => {
                if (tool === "remote_mcp" && args.action === "call" && args.tool === "echo") {
                    return {
                        subject: `remote_mcp call ${String(args.server)}/${String(args.tool)}`,
                        decision: {
                            action: "block",
                            source: "rules",
                            reason: "synthetic remote_mcp block",
                            terminate: false,
                        },
                    };
                }

                if (tool === "remote_mcp" && args.action === "call" && args.tool === "add") {
                    return {
                        subject: `remote_mcp call ${String(args.server)}/${String(args.tool)}`,
                        decision: {
                            action: "ask",
                            source: "rules",
                            reason: "synthetic remote_mcp ask",
                        },
                    };
                }

                return origJudge(tool, args, cwd);
            };

            const guest = app.config.addUser("Guest", "guest");
            const sshId = await newSession(app, `ssh://box-a${workDir}`);

            // 1. Guard `block` verdict stops remote_mcp BEFORE process creation and audits safely.
            lastToolText = "";
            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "calc-a",
                    tool: "echo",
                    arguments: { text: secretArg },
                },
            };
            await say(app, sshId, "run guard-blocked mcp call");
            assert.match(lastToolText, /Lancet Guard blocked this remote_mcp call/);
            assert.equal(
                existsSync(markerFile),
                false,
                "guard block must prevent remote MCP process creation",
            );

            const auditEntries = readAuditEntries(dataDir);
            const auditRaw = readFileSync(join(dataDir, "x.pocket-remote", "audit.jsonl"), "utf8");

            assert.ok(
                auditEntries.some(
                    (entry) =>
                        entry.kind === "tool-blocked" &&
                        entry.machine === "box-a" &&
                        entry.subject === "remote_mcp call calc-a/echo",
                ),
                "guard block must be audited as tool-blocked",
            );
            assert.equal(
                auditRaw.includes(secretArg),
                false,
                "tool-blocked audit entry must never leak untrusted MCP arguments",
            );

            // 2. Guard `ask` verdict creates ownerOnlyDecision approval: guest allow/deny -> 403;
            //    owner allow executes over real loopback SSH.
            lastToolText = "";
            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "calc-a",
                    tool: "add",
                    arguments: { a: 20, b: 22 },
                },
            };
            const askSub = await app.commands.submit(sshId, owner(app), {
                text: "run guard-asked mcp call",
                requestId: "guard-ask-mcp-1",
            });

            await until(
                () => app.approvals.forConversation(sshId).length === 1,
                "remote_mcp guard approval card",
            );
            const card = app.approvals.forConversation(sshId)[0]!;

            assert.equal(card.tool, "remote_mcp");
            assert.equal(card.ownerOnly, true);
            assert.equal(card.ownerOnlyDecision, true);

            for (const allow of [true, false]) {
                const guestRes = await apiJson(
                    http.base,
                    guest.token,
                    "POST",
                    `/api/approvals/${encodeURIComponent(card.id)}`,
                    { allow, source: "app" },
                );

                assert.equal(
                    guestRes.status,
                    403,
                    `guest allow=${allow} on remote_mcp guard card must return 403`,
                );
            }

            assert.equal(
                existsSync(markerFile),
                false,
                "remote MCP process must not spawn while waiting for owner approval",
            );

            const ownerAllow = await apiJson(
                http.base,
                app.config.ownerToken,
                "POST",
                `/api/approvals/${encodeURIComponent(card.id)}`,
                { allow: true, source: "app" },
            );

            assert.equal(ownerAllow.status, 200);
            await (await app.harness.submission(askSub.submissionId, context))!.wait(context);
            assert.match(lastToolText, /sum\(guard-box\)=42/);
            assert.equal(existsSync(markerFile), true);
            const pid = readPidFile(pidFile);

            if (pid !== undefined) {
                observedPids.add(pid);
            }
        } finally {
            await http.close();
            await app.close();
        }

        for (const pid of observedPids) {
            await until(() => !isProcessAlive(pid), `guard fixture pid ${pid} to exit`, 3_000);
        }
    },
);

// ─── Scenario 5a: Mid-flight config / trust / cancellation revocation kills remote process ─────

test(
    "scenario 5a: mid-flight MCP disable, MCP remove, machine disable, forget host key, and explicit abort immediately kill active remote MCP process",
    { skip: sshdSkip },
    async () => {
        const sshd = sshdA!;
        const dataDir = join(root, "s5a-data");
        const workDir = join(sshd.home, "s5a-work");
        const readyFile = join(workDir, "slow.ready");
        const pidFile = join(workDir, "slow.pid");

        mkdirSync(workDir, { recursive: true });
        await seedSshMachine(dataDir, "box-a", sshd, "Box A");

        let lastToolText = "";
        let lastToolIsError: boolean | undefined;
        let nextCall: { name: string; args: ToolCallArgs } | undefined;

        const model = scriptedModel((request) => {
            const messages = (
                request as {
                    messages: { role: string; isError?: boolean; content: unknown }[];
                }
            ).messages;
            const latestTool = messages.findLast((msg) => msg.role === "toolResult");

            if (latestTool !== undefined) {
                lastToolText =
                    typeof latestTool.content === "string"
                        ? latestTool.content
                        : (latestTool.content as { type: string; text?: string }[])
                              .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
                              .join("");
                lastToolIsError = latestTool.isError;
            }

            if (messages.at(-1)?.role === "toolResult") {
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
        const http = await startHttp(app);

        try {
            await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
            await app.setExtensionEnabled(owner(app), "tool-search.ts", false);

            const addSlowServer = async (serverId: string) => {
                const res = await apiJson(
                    http.base,
                    app.config.ownerToken,
                    "POST",
                    "/api/x/remote-machines/machines/box-a/mcp",
                    {
                        id: serverId,
                        name: `Slow ${serverId}`,
                        command: process.execPath,
                        args: [
                            fixturePath,
                            `--tag=${serverId}`,
                            `--ready-file=${readyFile}`,
                            `--pid-file=${pidFile}`,
                        ],
                        enabled: true,
                    },
                );

                assert.equal(res.status, 200);
            };

            await addSlowServer("slow-a");
            await addSlowServer("slow-b");

            const sshId = await newSession(app, `ssh://box-a${workDir}`);

            const launchSlowWait = async (serverId: string, ms = 9_000) => {
                rmSync(readyFile, { force: true });
                rmSync(pidFile, { force: true });
                lastToolText = "";
                lastToolIsError = undefined;
                nextCall = {
                    name: "remote_mcp",
                    args: {
                        action: "call",
                        server: serverId,
                        tool: "slow_wait",
                        arguments: { ms },
                    },
                };

                const sub = await app.commands.submit(sshId, owner(app), {
                    text: `run slow_wait on ${serverId}`,
                    requestId: crypto.randomUUID(),
                });

                await until(() => existsSync(readyFile), `readyFile for ${serverId}`, 10_000);
                const pid = readPidFile(pidFile);

                assert.ok(pid !== undefined, "expected fixture pid in pidFile");
                assert.equal(isProcessAlive(pid), true, "fixture must be alive while waiting");

                return {
                    pid,
                    waitDone: async () => {
                        await (await app.harness.submission(sub.submissionId, context))!.wait(
                            context,
                        );
                    },
                };
            };

            // 1. Mid-flight MCP server disable.
            {
                const run = await launchSlowWait("slow-a");
                const t0 = Date.now();
                const res = await apiJson(
                    http.base,
                    app.config.ownerToken,
                    "PUT",
                    "/api/x/remote-machines/machines/box-a/mcp/slow-a",
                    { enabled: false },
                );

                assert.equal(res.status, 200);
                await run.waitDone();
                assert.ok(Date.now() - t0 < 5_000, "disable must abort immediately");
                const texts = await modelTexts(app, sshId);

                assert.equal(
                    lastToolIsError,
                    true,
                    `expected error toolResult; lastToolText=${JSON.stringify(lastToolText)} modelTexts=${JSON.stringify(texts.slice(-4))}`,
                );
                assert.equal(lastToolText.includes("slow_done"), false);
                await until(
                    () => !isProcessAlive(run.pid),
                    `pid ${run.pid} dead after MCP disable`,
                    3_000,
                );
            }

            // 2. Mid-flight MCP server remove.
            {
                const run = await launchSlowWait("slow-b");
                const t0 = Date.now();
                const res = await apiJson(
                    http.base,
                    app.config.ownerToken,
                    "DELETE",
                    "/api/x/remote-machines/machines/box-a/mcp/slow-b",
                );

                assert.equal(res.status, 200);
                await run.waitDone();
                assert.ok(Date.now() - t0 < 5_000, "remove must abort immediately");
                assert.equal(lastToolIsError, true);
                assert.equal(lastToolText.includes("slow_done"), false);
                await until(
                    () => !isProcessAlive(run.pid),
                    `pid ${run.pid} dead after MCP remove`,
                    3_000,
                );
            }

            // Re-enable slow-a for machine disable, forget host key, and explicit abort tests.
            const reEnable = await apiJson(
                http.base,
                app.config.ownerToken,
                "PUT",
                "/api/x/remote-machines/machines/box-a/mcp/slow-a",
                { enabled: true },
            );

            assert.equal(reEnable.status, 200);

            // 3. Mid-flight machine disable.
            {
                const run = await launchSlowWait("slow-a");
                const t0 = Date.now();
                const res = await apiJson(
                    http.base,
                    app.config.ownerToken,
                    "POST",
                    "/api/x/remote-machines/machines/box-a/enabled",
                    { on: false },
                );

                assert.equal(res.status, 200);
                await run.waitDone();
                assert.ok(Date.now() - t0 < 5_000, "machine disable must abort immediately");
                assert.equal(lastToolIsError, true);
                assert.equal(lastToolText.includes("slow_done"), false);
                await until(
                    () => !isProcessAlive(run.pid),
                    `pid ${run.pid} dead after machine disable`,
                    3_000,
                );

                const turnBackOn = await apiJson(
                    http.base,
                    app.config.ownerToken,
                    "POST",
                    "/api/x/remote-machines/machines/box-a/enabled",
                    { on: true },
                );

                assert.equal(turnBackOn.status, 200);
            }

            // 4. Mid-flight forget host key.
            {
                const run = await launchSlowWait("slow-a");
                const t0 = Date.now();
                const res = await apiJson(
                    http.base,
                    app.config.ownerToken,
                    "POST",
                    "/api/x/remote-machines/machines/box-a/forget",
                );

                assert.equal(res.status, 200);
                await run.waitDone();
                assert.ok(Date.now() - t0 < 5_000, "forget host key must abort immediately");
                assert.equal(lastToolIsError, true);
                assert.equal(lastToolText.includes("slow_done"), false);
                await until(
                    () => !isProcessAlive(run.pid),
                    `pid ${run.pid} dead after forget host key`,
                    3_000,
                );

                // Re-pin host key and wait past registry/known_hosts stamp check interval.
                writeKnownHostPin(dataDir, "box-a", sshd);
                await new Promise((resolve) => setTimeout(resolve, 1_100));
            }

            // 5. Mid-flight explicit cancellation via app.commands.abort.
            {
                const run = await launchSlowWait("slow-a");
                const t0 = Date.now();

                await app.commands.abort(sshId, owner(app));
                await run.waitDone();
                assert.ok(Date.now() - t0 < 5_000, "explicit abort must finish promptly");
                assert.equal(lastToolText.includes("slow_done"), false);
                await until(
                    () => !isProcessAlive(run.pid),
                    `pid ${run.pid} dead after explicit abort`,
                    3_000,
                );
            }
        } finally {
            await http.close();
            await app.close();
        }
    },
);

// ─── Scenario 5b: Mid-flight owner token rotation fails closed and kills remote process ────────

test(
    "scenario 5b: mid-flight owner token rotation fails closed and kills active remote MCP process promptly",
    { skip: sshdSkip },
    async () => {
        const sshd = sshdA!;
        const dataDir = join(root, "s5b-data");
        const workDir = join(sshd.home, "s5b-work");
        const readyFile = join(workDir, "slow-rot.ready");
        const pidFile = join(workDir, "slow-rot.pid");

        mkdirSync(workDir, { recursive: true });
        await seedSshMachine(dataDir, "box-a", sshd, "Box A");

        const reg = new MachineRegistry(join(dataDir, "x.pocket-remote"));

        await reg.addMcpServer("box-a", {
            id: "slow-rot",
            name: "Slow Rotate",
            command: process.execPath,
            args: [
                fixturePath,
                "--tag=slow-rot",
                `--ready-file=${readyFile}`,
                `--pid-file=${pidFile}`,
            ],
            enabled: true,
        });

        let lastToolText = "";
        let lastToolIsError: boolean | undefined;
        let nextCall: { name: string; args: ToolCallArgs } | undefined;

        const model = scriptedModel((request) => {
            const messages = (
                request as {
                    messages: { role: string; isError?: boolean; content: unknown }[];
                }
            ).messages;
            const latestTool = messages.findLast((msg) => msg.role === "toolResult");

            if (latestTool !== undefined) {
                lastToolText =
                    typeof latestTool.content === "string"
                        ? latestTool.content
                        : (latestTool.content as { type: string; text?: string }[])
                              .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
                              .join("");
                lastToolIsError = latestTool.isError;
            }

            if (messages.at(-1)?.role === "toolResult") {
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
        let observedPid: number | undefined;

        try {
            await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
            await app.setExtensionEnabled(owner(app), "tool-search.ts", false);

            const sshId = await newSession(app, `ssh://box-a${workDir}`);

            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "slow-rot",
                    tool: "slow_wait",
                    arguments: { ms: 6_000 },
                },
            };

            const sub = await app.commands.submit(sshId, owner(app), {
                text: "run slow_wait across owner token rotation",
                requestId: "rot-slow-1",
            });

            await until(() => existsSync(readyFile), "readyFile for slow-rot", 10_000);
            const pid = readPidFile(pidFile);

            assert.ok(pid !== undefined);
            observedPid = pid;
            assert.equal(isProcessAlive(pid), true);

            const t0 = Date.now();

            app.config.rotateOwnerToken();

            // Must fail closed AND kill the active remote process promptly (well before 6000 ms).
            await until(
                () => !isProcessAlive(pid),
                `pid ${pid} dead promptly after owner token rotation`,
                3_000,
            );
            await (await app.harness.submission(sub.submissionId, context))!.wait(context);

            assert.ok(
                Date.now() - t0 < 3_500,
                "owner token rotation must abort active remote MCP promptly",
            );
            assert.equal(lastToolIsError, true);
            assert.equal(lastToolText.includes("slow_done"), false);
            assert.match(lastToolText, /Owner authorization changed|cancelled|revoked/i);
        } finally {
            await app.close();

            if (observedPid !== undefined && isProcessAlive(observedPid)) {
                try {
                    process.kill(observedPid, "SIGTERM");
                } catch {
                    // Already exited.
                }
            }
        }
    },
);

// ─── Scenario 5c: Budgets (concurrency, stdout flood, stderr flood, oversized reply, idle) ─────

test(
    "scenario 5c: budgets enforce concurrency cap, stdout line flood, stderr flood, idle timeout, and oversized reply truncation over real loopback sshd",
    { skip: sshdSkip },
    async () => {
        const sshd = sshdA!;
        const dataDir = join(root, "s5c-data");
        const workDir = join(sshd.home, "s5c-work");
        const readyFile = join(workDir, "budget.ready");
        const pidFile = join(workDir, "budget.pid");

        mkdirSync(workDir, { recursive: true });
        await seedSshMachine(dataDir, "box-a", sshd, "Box A");

        const server: StoredMcpServer = {
            id: "budget-srv",
            name: "Budget Server",
            command: process.execPath,
            args: [
                fixturePath,
                "--tag=budget",
                `--ready-file=${readyFile}`,
                `--pid-file=${pidFile}`,
            ],
            enabled: true,
        };

        const limits: RemoteMcpLimits = {
            maxConcurrentPerMachine: 1,
            maxConcurrentTotal: 2,
            maxStdoutLines: 100,
            maxStderrBytes: 4_096,
            idleTimeoutMs: 500,
            requestTimeoutMs: 10_000,
            closeTimeoutMs: 500,
            maxReplyBytes: 1_024,
        };

        const runtime = createRemoteMachinesRuntime({ dataDir });
        const manager = new RemoteMcpManager(runtime, limits);

        const allowAuth = async () => {};

        try {
            // 1. Concurrency cap (`maxConcurrentPerMachine: 1`).
            {
                rmSync(readyFile, { force: true });
                rmSync(pidFile, { force: true });
                const controller = new AbortController();
                const first = manager.callTool({
                    machineId: "box-a",
                    remotePath: workDir,
                    server,
                    toolName: "slow_wait",
                    toolArguments: { ms: 4_000 },
                    signal: controller.signal,
                    assertAuthorized: allowAuth,
                });

                try {
                    await until(() => existsSync(readyFile), "first slow_wait ready", 10_000);
                    const pid = readPidFile(pidFile)!;

                    assert.equal(isProcessAlive(pid), true);
                    await assert.rejects(
                        () =>
                            manager.callTool({
                                machineId: "box-a",
                                remotePath: workDir,
                                server,
                                toolName: "echo",
                                toolArguments: { text: "overlap" },
                                assertAuthorized: allowAuth,
                            }),
                        /Too many remote MCP calls are already running on "box-a"/,
                    );

                    controller.abort();
                    await assert.rejects(() => first, /cancelled/i);
                    await until(() => !isProcessAlive(pid), `concurrency pid ${pid} exited`, 3_000);
                } finally {
                    controller.abort();
                    await first.catch(() => {});
                }

                assert.equal(manager.activeCount, 0);
            }

            // 2. Stdout line flood (`flood_stdout_lines`).
            {
                rmSync(pidFile, { force: true });
                await assert.rejects(
                    () =>
                        manager.callTool({
                            machineId: "box-a",
                            remotePath: workDir,
                            server,
                            toolName: "flood_stdout_lines",
                            toolArguments: { lines: 500 },
                            assertAuthorized: allowAuth,
                        }),
                    /stdout limit/i,
                );
                const pid = readPidFile(pidFile);

                if (pid !== undefined) {
                    await until(() => !isProcessAlive(pid), `stdout-flood pid ${pid} dead`, 3_000);
                }

                assert.equal(manager.activeCount, 0);
            }

            // 3. Stderr flood (`flood_stderr`).
            {
                rmSync(pidFile, { force: true });
                await assert.rejects(
                    () =>
                        manager.callTool({
                            machineId: "box-a",
                            remotePath: workDir,
                            server,
                            toolName: "flood_stderr",
                            toolArguments: { bytes: 16_384 },
                            assertAuthorized: allowAuth,
                        }),
                    /stderr limit/i,
                );
                const pid = readPidFile(pidFile);

                if (pid !== undefined) {
                    await until(() => !isProcessAlive(pid), `stderr-flood pid ${pid} dead`, 3_000);
                }

                assert.equal(manager.activeCount, 0);
            }

            // 4. Bounded idle timeout (`slow_wait` > `idleTimeoutMs`).
            {
                rmSync(pidFile, { force: true });
                const t0 = Date.now();

                await assert.rejects(
                    () =>
                        manager.callTool({
                            machineId: "box-a",
                            remotePath: workDir,
                            server,
                            toolName: "slow_wait",
                            toolArguments: { ms: 5_000 },
                            assertAuthorized: allowAuth,
                        }),
                    /idle timeout/i,
                );
                assert.ok(Date.now() - t0 < 4_000, "idle timeout must fire well before 5s");
                const pid = readPidFile(pidFile);

                if (pid !== undefined) {
                    await until(() => !isProcessAlive(pid), `idle-timeout pid ${pid} dead`, 3_000);
                }

                assert.equal(manager.activeCount, 0);
            }
        } finally {
            manager.terminateAll("test cleanup");
            runtime.close(true);
        }

        // 5. Oversized reply truncation through full `remote_mcp` tool via `mcpLimits` seam loader.
        const seamDataDir = join(root, "s5c-seam-data");
        const seamPidFile = join(workDir, "oversized.pid");

        await seedSshMachine(seamDataDir, "box-a", sshd, "Box A");
        const seamReg = new MachineRegistry(join(seamDataDir, "x.pocket-remote"));

        await seamReg.addMcpServer("box-a", {
            id: "big-srv",
            name: "Big Server",
            command: process.execPath,
            args: [fixturePath, "--tag=big", `--pid-file=${seamPidFile}`],
            enabled: true,
        });

        const seam = installSeamExtension(seamDataDir, "oversized", {
            mcpLimits: { maxReplyBytes: 1_024 },
        });
        let lastToolText = "";
        let nextCall: { name: string; args: ToolCallArgs } | undefined;

        const model = scriptedModel((request) => {
            const messages = (request as { messages: { role: string; content: unknown }[] })
                .messages;
            const last = messages.at(-1);

            if (last?.role === "toolResult") {
                lastToolText =
                    typeof last.content === "string"
                        ? last.content
                        : (last.content as { type: string; text?: string }[])
                              .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
                              .join("");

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

        const app = await openApp(model, seamDataDir);

        try {
            await app.setExtensionEnabled(owner(app), seam.fileName, true);
            await app.setExtensionEnabled(owner(app), "tool-search.ts", false);

            const sshId = await newSession(app, `ssh://box-a${workDir}`);

            nextCall = {
                name: "remote_mcp",
                args: {
                    action: "call",
                    server: "big-srv",
                    tool: "oversized_reply",
                    arguments: { bytes: 8_192 },
                },
            };
            await say(app, sshId, "call oversized_reply");
            assert.match(lastToolText, /\[truncated at 1024 bytes\]/);
            assert.ok(
                Buffer.byteLength(lastToolText, "utf8") < 2_048,
                "truncated remote_mcp reply must stay tightly bounded",
            );
        } finally {
            seam.cleanup();
            await app.close();
        }

        const seamPid = readPidFile(seamPidFile);

        if (seamPid !== undefined) {
            await until(() => !isProcessAlive(seamPid), `oversized pid ${seamPid} dead`, 3_000);
        }
    },
);

// ─── Scenario 5d: Fail-closed when remote pi-env daemon lacks "process" feature ────────────────

test("scenario 5d: fails closed with clear error and zero local spawn fallback when remote pi-env daemon lacks process feature", async () => {
    const dataDir = join(root, "s5d-data");
    const remoteHome = join(root, "s5d-home");
    const markerFile = join(root, "s5d-no-local-fallback.marker");
    const remoteDir = join(dataDir, "x.pocket-remote");

    mkdirSync(remoteHome, { recursive: true });
    const registry = new MachineRegistry(remoteDir);

    await registry.add({
        id: "old-box",
        name: "Old Daemon Box",
        host: "127.0.0.1",
        port: 2222,
        user: currentUser,
    });
    await registry.setPlatform("old-box", {
        platform: "linux",
        arch: hostArch,
        home: remoteHome,
    });
    await registry.addMcpServer("old-box", {
        id: "calc-old",
        name: "Calc Old",
        command: process.execPath,
        args: [fixturePath, "--tag=old", `--marker=${markerFile}`],
        enabled: true,
    });
    writeFileSync(
        join(remoteDir, "known_hosts"),
        `${hostKeyAlias("old-box")} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKeyForLocalUnitTestOnly0000000000000000\n`,
        { mode: 0o600 },
    );

    const seam = installSeamExtension(dataDir, "no_process_feature", {
        connectionDeps: {
            detectPlatform: async () => ({
                platform: "linux",
                arch: hostArch,
                home: remoteHome,
                warnings: [],
            }),
            deployDaemon: async () => "/remote/pi-env-old",
            createTransport: createNoProcessFeatureTransport(remoteHome),
        },
    });

    let lastToolText = "";
    let lastToolIsError: boolean | undefined;
    let nextCall: { name: string; args: ToolCallArgs } | undefined;

    const model = scriptedModel((request) => {
        const messages = (
            request as {
                messages: { role: string; isError?: boolean; content: unknown }[];
            }
        ).messages;
        const last = messages.at(-1);

        if (last?.role === "toolResult") {
            lastToolText =
                typeof last.content === "string"
                    ? last.content
                    : (last.content as { type: string; text?: string }[])
                          .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
                          .join("");
            lastToolIsError = last.isError;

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

    try {
        await app.setExtensionEnabled(owner(app), seam.fileName, true);
        await app.setExtensionEnabled(owner(app), "tool-search.ts", false);

        const sshId = await newSession(app, `ssh://old-box${remoteHome}`);

        nextCall = {
            name: "remote_mcp",
            args: {
                action: "call",
                server: "calc-old",
                tool: "echo",
                arguments: { text: "must-fail-closed" },
            },
        };
        await say(app, sshId, "call mcp on old daemon");

        assert.equal(lastToolIsError, true);
        assert.match(lastToolText, /does not support stdio process pipes/i);
        assert.equal(
            existsSync(markerFile),
            false,
            "missing remote process capability must never fall back to local spawn",
        );
    } finally {
        seam.cleanup();
        await app.close();
    }
});
