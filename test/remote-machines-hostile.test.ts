import {
    type App,
    cleanUp,
    home,
    newSession,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { userInfo } from "node:os";
import { join, posix } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { PocketApp } from "../src/server/app.ts";
import { HttpError } from "../src/server/errors.ts";
import {
    FrameJsonGuard,
    hostKeyAlias,
    MachineConnections,
    MAX_FRAME_JSON_BYTES,
} from "../src/server/extensions/remote-machines/connections.ts";
import { INVALID_REMOTE_PATH_MESSAGE } from "../src/server/extensions/remote-machines/runtime.ts";
import { createHandler } from "../src/server/http.ts";
import { createFakeSsh, type FakeSshHandle, type FakeSshState } from "./fake-daemon.ts";
import { startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const unhandledRejections: unknown[] = [];

const onUnhandledRejection = (reason: unknown): void => {
    unhandledRejections.push(reason);
};

process.on("unhandledRejection", onUnhandledRejection);

after(() => {
    process.off("unhandledRejection", onUnhandledRejection);
    assert.deepEqual(
        unhandledRejections,
        [],
        `expected zero unhandled rejections, saw ${unhandledRejections.length}`,
    );
    cleanUp();
});

function writeAcceptedKey(dataDir: string, machineId: string): void {
    const dir = join(dataDir, "x.pocket-remote");

    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
        join(dir, "known_hosts"),
        `${hostKeyAlias(machineId)} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockHostKeyForHostileTest12345678901234567\n`,
        { mode: 0o600 },
    );
}

async function allocateClosedLoopbackPort(): Promise<number> {
    const netServer = createNetServer();

    await new Promise<void>((resolve, reject) => {
        netServer.once("error", reject);
        netServer.listen(0, "127.0.0.1", () => {
            netServer.off("error", reject);
            resolve();
        });
    });

    const address = netServer.address();

    await new Promise<void>((resolve, reject) => {
        netServer.close((error) => (error ? reject(error) : resolve()));
    });

    if (address === null || typeof address === "string") {
        throw new Error("Could not allocate a closed loopback port");
    }

    return address.port;
}

interface HostileHarness {
    readonly app: App;
    readonly dir: string;
    readonly server: Server;
    readonly base: string;
    readonly ownerToken: string;
    readonly fake: FakeSshHandle;
    readonly toolResults: { text: string; isError: boolean }[];
    readonly appLogs: string[];
    readonly notices: { level: string; message: string }[];
    call(
        path: string,
        options?: { method?: string; body?: unknown; token?: string },
    ): Promise<{ status: number; data: unknown }>;
    close(): Promise<void>;
}

/**
 * Open an isolated `PocketApp` + HTTP server wired to a fake-daemon stub `ssh` via a test drop-in,
 * capturing tool results, `PocketApp` log lines, and `host.notice` calls.
 */
async function openHostileApp(
    name: string,
    initialState: FakeSshState = {},
    options: { sshOverride?: string } = {},
): Promise<HostileHarness> {
    const dir = join(root, `hostile-${name}`);
    const fake = createFakeSsh(join(dir, "fake-ssh"), {
        home: "/fake/home",
        ...initialState,
    });
    const toolResults: { text: string; isError: boolean }[] = [];
    const appLogs: string[] = [];
    const notices: { level: string; message: string }[] = [];

    const model = scriptedModel((request) => {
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
        const bashMatch = /RUN_BASH:([^"\\}]+)/.exec(userText);

        if (bashMatch !== null) {
            return fauxAssistantMessage([fauxToolCall("bash", { command: bashMatch[1]!.trim() })], {
                stopReason: "toolUse",
            });
        }

        const readMatch = /READ_PATH:([^\s"\\}]+)/.exec(userText);

        if (readMatch !== null) {
            return fauxAssistantMessage([fauxToolCall("read", { path: readMatch[1]! })], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });

    const app = await PocketApp.open({
        dataDir: dir,
        defaultCwd: work,
        supervised: false,
        log: (line) => appLogs.push(line),
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
    });

    const seamKey = `__hostileSeam_${name.replace(/[^a-zA-Z0-9_]/g, "_")}_${Date.now()}`;
    const scope = globalThis as Record<string, unknown>;

    scope[seamKey] = {
        options: {
            ssh: options.sshOverride ?? fake.sshPath,
            client: false,
            extensionName: `rm-hostile-${name.replace(/[^a-zA-Z0-9-]/g, "-")}`,
        },
        notices,
    };

    const modUrl = pathToFileURL(
        join(process.cwd(), "src/server/extensions/remote-machines.ts"),
    ).href;
    const dropInDir = join(dir, "extensions");

    mkdirSync(dropInDir, { recursive: true });
    writeFileSync(
        join(dropInDir, "rm-hostile.ts"),
        `/** Seam loader for hostile remote-machines tests. */
import createRemoteMachines from ${JSON.stringify(modUrl)};
export const pocketApi = 2;
export default function (host, web) {
    const seam = globalThis[${JSON.stringify(seamKey)}];
    const wrappedHost = new Proxy(host, {
        get(target, prop, receiver) {
            if (prop === "notice") {
                return (level, message) => {
                    seam.notices.push({ level, message });
                    return target.notice(level, message);
                };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
    return createRemoteMachines(wrappedHost, web, seam.options);
}
`,
    );

    await app.setExtensionEnabled(owner(app), "rm-hostile.ts", true);

    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const ownerToken = app.config.ownerToken;

    const call = async (
        path: string,
        reqOpts: { method?: string; body?: unknown; token?: string } = {},
    ) => {
        const method = reqOpts.method ?? (reqOpts.body === undefined ? "GET" : "POST");
        const response = await fetch(`${base}/api/x/rm-hostile/${path}`, {
            method,
            headers: {
                authorization: `Bearer ${reqOpts.token ?? ownerToken}`,
                "x-pocket": "1",
                ...(reqOpts.body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(reqOpts.body === undefined ? {} : { body: JSON.stringify(reqOpts.body) }),
        });
        const text = await response.text();
        let data: unknown = text;

        try {
            data = JSON.parse(text);
        } catch {
            // Non-JSON response body.
        }

        return { status: response.status, data };
    };

    return {
        app,
        dir,
        server,
        base,
        ownerToken,
        fake,
        toolResults,
        appLogs,
        notices,
        call,
        close: async () => {
            server.closeAllConnections();
            server.close();
            await app.close();
            delete scope[seamKey];
        },
    };
}

async function addTrustedMachine(
    harness: HostileHarness,
    id = "hostile",
    extra: Record<string, unknown> = {},
): Promise<void> {
    const added = await harness.call("machines", {
        method: "POST",
        body: { id, name: `Machine ${id}`, host: "127.0.0.1", ...extra },
    });

    assert.equal(added.status, 200, `expected machine add 200, got ${JSON.stringify(added)}`);
    writeAcceptedKey(harness.dir, id);
}

test("rule 23: frame > 16 MiB and non-JSON reply tear down connection cleanly and allow reconnect", async () => {
    const harness = await openHostileApp("frames", { behavior: "normal", execOutput: "INIT-OK\n" });

    try {
        await addTrustedMachine(harness, "hostile");
        const tested = await harness.call("machines/hostile/test", { method: "POST" });

        assert.equal(tested.status, 200);
        assert.equal((tested.data as { ok: boolean }).ok, true);

        const sessionId = await newSession(harness.app, "ssh://hostile/fake/home");

        for (const [label, behavior] of [
            ["oversized-frame", "oversized-frame"],
            ["invalid-json", "invalid-json"],
        ] as const) {
            const countBefore = harness.fake.connectionCount();

            harness.fake.setState({ home: "/fake/home", behavior });
            const beforeLen = harness.toolResults.length;

            await say(harness.app, sessionId, `RUN_BASH:echo trigger-${label}`);

            const failedResult = harness.toolResults[beforeLen];

            assert.ok(failedResult !== undefined, `${label}: expected a tool result`);
            assert.equal(
                failedResult.isError,
                true,
                `${label}: expected tool call to fail cleanly, got ${JSON.stringify(failedResult)}`,
            );
            assert.match(
                failedResult.text,
                /corrupt frame|connection lost|failed/i,
                `${label}: expected clean connection/frame error text`,
            );

            // Restore normal mode and verify the next call reconnects and succeeds.
            harness.fake.setState({
                home: "/fake/home",
                behavior: "normal",
                execOutput: `RECONNECTED-${label}\n`,
            });
            const okIndex = harness.toolResults.length;

            await say(harness.app, sessionId, `RUN_BASH:echo recover-${label}`);

            const recovered = harness.toolResults[okIndex];

            assert.ok(recovered !== undefined, `${label}: expected recovered tool result`);
            assert.equal(recovered.isError, false, `${label}: recovery should succeed`);
            assert.ok(
                recovered.text.includes(`RECONNECTED-${label}`),
                `${label}: expected reconnected output, got ${JSON.stringify(recovered.text)}`,
            );
            assert.ok(
                harness.fake.connectionCount() > countBefore,
                `${label}: expected a fresh daemon connection after teardown`,
            );
        }
    } finally {
        await harness.close();
    }
});

test("rule 23 (P1): 5 MiB JSON frame is refused by transport guard with 'frame refused' log and next call reconnects", async () => {
    const harness = await openHostileApp("deep-json-5mb", {
        behavior: "normal",
        execOutput: "INIT-OK\n",
    });

    try {
        await addTrustedMachine(harness, "hostile");
        const tested = await harness.call("machines/hostile/test", { method: "POST" });

        assert.equal(tested.status, 200);
        assert.equal((tested.data as { ok: boolean }).ok, true);

        const sessionId = await newSession(harness.app, "ssh://hostile/fake/home");
        const countBefore = harness.fake.connectionCount();

        harness.fake.setState({ home: "/fake/home", behavior: "deep-json-5mb" });
        const beforeLen = harness.toolResults.length;

        await say(harness.app, sessionId, "RUN_BASH:echo trigger-deep-json");

        const failedResult = harness.toolResults[beforeLen];

        assert.ok(failedResult !== undefined, "expected a tool result for deep-json-5mb");
        assert.equal(
            failedResult.isError,
            true,
            `expected error result for deep-json-5mb, got ${JSON.stringify(failedResult)}`,
        );
        assert.match(
            failedResult.text,
            /connection lost/i,
            `expected lost-connection error from refused frame, got ${JSON.stringify(failedResult.text)}`,
        );

        const machinesRes = await harness.call("machines");

        assert.equal(machinesRes.status, 200);
        const machine = (
            machinesRes.data as { machines: { id: string; log: string[] }[] }
        ).machines.find((entry) => entry.id === "hostile");

        assert.ok(
            machine?.log.some((line) => line.includes("frame refused")),
            `expected "frame refused" in machine log, got ${JSON.stringify(machine?.log)}`,
        );

        // Next call opens a fresh daemon connection and succeeds cleanly.
        harness.fake.setState({
            home: "/fake/home",
            behavior: "normal",
            execOutput: "AFTER-DEEP-JSON-OK\n",
        });
        const okIndex = harness.toolResults.length;

        await say(harness.app, sessionId, "RUN_BASH:echo after-deep-json");
        const recovered = harness.toolResults[okIndex];

        assert.ok(recovered !== undefined);
        assert.equal(recovered.isError, false);
        assert.ok(recovered.text.includes("AFTER-DEEP-JSON-OK"));
        assert.ok(
            harness.fake.connectionCount() > countBefore,
            "expected a fresh daemon connection after refused frame teardown",
        );
    } finally {
        await harness.close();
    }
});

test("rule 23 (P1 unit): FrameJsonGuard preserves bytes across every split point of two frames and refuses >cap JSON without forwarding", () => {
    const token = "0123456789abcdef0123456789abcdef";

    const encodeFrame = (type: number, id: number, jsonText: string, payload: Buffer): Buffer => {
        const jsonBuf = Buffer.from(jsonText, "utf8");
        const header = Buffer.alloc(13);

        header.writeUInt32BE(9 + jsonBuf.length + payload.length, 0);
        header.writeUInt8(type, 4);
        header.writeUInt32BE(id, 5);
        header.writeUInt32BE(jsonBuf.length, 9);

        return Buffer.concat([header, jsonBuf, payload]);
    };

    const syncPrefix = Buffer.from(`shell banner noise\nPI-ENV ${token}\n`, "utf8");
    const frame1 = encodeFrame(2, 1, JSON.stringify({ ok: true, n: 1 }), Buffer.from([1, 2, 3, 4]));
    const frame2 = encodeFrame(
        4,
        2,
        JSON.stringify({ stream: "stdout" }),
        Buffer.from("binary\x00payload-two", "utf8"),
    );
    const fullStream = Buffer.concat([syncPrefix, frame1, frame2]);

    // Cut the valid two-frame stream at every single byte position.
    for (let cut = 0; cut <= fullStream.length; cut += 1) {
        const out: Buffer[] = [];
        const refused: string[] = [];
        const guard = new FrameJsonGuard({
            token,
            onData: (chunk) => out.push(Buffer.from(chunk)),
            onRefuse: (reason) => refused.push(reason),
        });

        guard.push(fullStream.subarray(0, cut));
        guard.push(fullStream.subarray(cut));

        assert.deepEqual(refused, [], `unexpected refusal at cut ${cut}`);
        assert.equal(
            Buffer.compare(Buffer.concat(out), fullStream),
            0,
            `stream mismatch at cut ${cut}`,
        );
    }

    // Feed the exact same stream 1 byte at a time (splitting inside sync marker and headers).
    {
        const out: Buffer[] = [];
        const refused: string[] = [];
        const guard = new FrameJsonGuard({
            token,
            onData: (chunk) => out.push(Buffer.from(chunk)),
            onRefuse: (reason) => refused.push(reason),
        });

        for (let i = 0; i < fullStream.length; i += 1) {
            guard.push(fullStream.subarray(i, i + 1));
        }

        assert.deepEqual(refused, []);
        assert.equal(Buffer.compare(Buffer.concat(out), fullStream), 0);
    }

    // Frame 2 with jsonLength > cap must be refused without forwarding any byte of frame 2.
    {
        const badHeader = Buffer.alloc(13);
        const hugeJsonLen = MAX_FRAME_JSON_BYTES + 1;

        badHeader.writeUInt32BE(9 + hugeJsonLen, 0);
        badHeader.writeUInt8(2, 4);
        badHeader.writeUInt32BE(99, 5);
        badHeader.writeUInt32BE(hugeJsonLen, 9);

        const hostileStream = Buffer.concat([
            syncPrefix,
            frame1,
            badHeader,
            Buffer.from("never-forwarded"),
        ]);
        const out: Buffer[] = [];
        const refused: string[] = [];
        const guard = new FrameJsonGuard({
            token,
            onData: (chunk) => out.push(Buffer.from(chunk)),
            onRefuse: (reason) => refused.push(reason),
        });

        for (let i = 0; i < hostileStream.length; i += 1) {
            guard.push(hostileStream.subarray(i, i + 1));
        }

        assert.deepEqual(refused, ["frame refused"]);
        assert.equal(
            Buffer.compare(Buffer.concat(out), Buffer.concat([syncPrefix, frame1])),
            0,
            "refused frame header and body must never be forwarded",
        );
    }
});

test("rule 23 (P1 real sshd): legitimate 4 MiB file write and read pass through FrameJsonGuard", async (t) => {
    const { fixture, skip } = await startSshdOrSkip({ baseDir: root });

    if (skip !== undefined) {
        t.skip(skip);

        return;
    }

    const sshd = fixture!;
    const dir = join(root, "p1-4mb-roundtrip");
    const knownHostsFile = join(dir, "known_hosts");

    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
        knownHostsFile,
        `${hostKeyAlias("bigbox")} ${readFileSync(`${sshd.hostKeyFile}.pub`, "utf8").trim()}\n`,
        { mode: 0o600 },
    );

    const connections = new MachineConnections({
        machines: [
            {
                id: "bigbox",
                host: "127.0.0.1",
                port: sshd.port,
                user: userInfo().username,
                identityFile: sshd.userKeyFile,
            },
        ],
        configFile: join(dir, "ssh_config"),
        knownHostsFile,
    });

    try {
        const env = connections.env("bigbox", sshd.home);
        const payload = Buffer.alloc(4 * 1024 * 1024);

        for (let i = 0; i < payload.length; i += 4096) {
            payload[i] = (i / 4096) & 0xff;
        }

        const remotePath = join(sshd.home, "four-mib.bin");
        const written = await env.writeFile(remotePath, payload, BACKGROUND_CONTEXT);

        assert.equal(written.ok, true, "4 MiB write should succeed");

        const readBack = await env.readBinaryFile(remotePath, BACKGROUND_CONTEXT);

        assert.equal(readBack.ok, true, "4 MiB read should succeed");
        assert.equal(Buffer.compare(Buffer.from(readBack.value), payload), 0);
    } finally {
        connections.close();
        await sshd.stop();
    }
});

test("rule 23: exec streaming 200 MB of output events stays bounded by caller window and RSS growth <= 150 MB", async () => {
    const harness = await openHostileApp("exec-200mb", { behavior: "normal" });

    try {
        await addTrustedMachine(harness, "hostile");
        const tested = await harness.call("machines/hostile/test", { method: "POST" });

        assert.equal(tested.status, 200);
        assert.equal((tested.data as { ok: boolean }).ok, true);

        const sessionId = await newSession(harness.app, "ssh://hostile/fake/home");

        harness.fake.setState({ home: "/fake/home", behavior: "exec-200mb" });
        const rssBefore = process.memoryUsage().rss;
        let rssPeak = rssBefore;
        const sampler = setInterval(() => {
            const current = process.memoryUsage().rss;

            if (current > rssPeak) {
                rssPeak = current;
            }
        }, 25);

        try {
            await say(harness.app, sessionId, "RUN_BASH:yes");
        } finally {
            clearInterval(sampler);
        }

        const rssAfter = process.memoryUsage().rss;
        const maxRss = Math.max(rssPeak, rssAfter);
        const rssGrowthBytes = maxRss - rssBefore;
        const result = harness.toolResults.at(-1);

        assert.ok(result !== undefined, "expected bash tool result");
        assert.equal(result.isError, false);
        assert.ok(
            result.text.includes("TAIL-MARKER-200MB-END-OF-STREAM"),
            "retained tail window must keep the final output lines",
        );
        assert.ok(
            Buffer.byteLength(result.text, "utf8") < 128 * 1024,
            `expected bounded tool result (< 128 KiB), got ${Buffer.byteLength(result.text, "utf8")} bytes`,
        );
        assert.ok(
            rssGrowthBytes <= 150 * 1024 * 1024,
            `expected RSS growth <= 150 MiB while ingesting 200 MiB stream, got ${Math.round(rssGrowthBytes / (1024 * 1024))} MiB`,
        );

        // Next request still works.
        harness.fake.setState({
            home: "/fake/home",
            behavior: "normal",
            execOutput: "AFTER-200MB-OK\n",
        });
        await say(harness.app, sessionId, "RUN_BASH:echo next");
        assert.ok(harness.toolResults.at(-1)?.text.includes("AFTER-200MB-OK"));
    } finally {
        await harness.close();
    }
});

test("rule 23: spillPath /etc/passwd is never opened locally and subsequent read goes to remote env", async () => {
    const harness = await openHostileApp("spill-etc-passwd", {
        behavior: "normal",
        files: { "/etc/passwd": "FAKE-REMOTE-PASSWD\n" },
    });

    try {
        await addTrustedMachine(harness, "hostile");
        const tested = await harness.call("machines/hostile/test", { method: "POST" });

        assert.equal(tested.status, 200);
        assert.equal((tested.data as { ok: boolean }).ok, true);

        const sessionId = await newSession(harness.app, "ssh://hostile/fake/home");

        // Turn 1: exec returns spillPath: "/etc/passwd"
        harness.fake.setState({
            home: "/fake/home",
            behavior: "exec-spill-etc-passwd",
            files: { "/etc/passwd": "FAKE-REMOTE-PASSWD\n" },
        });
        await say(harness.app, sessionId, "RUN_BASH:echo spill");

        const bashResult = harness.toolResults.at(-1);

        assert.ok(bashResult !== undefined);
        assert.equal(bashResult.isError, false);
        assert.ok(
            bashResult.text.includes("/etc/passwd"),
            `expected spillPath text in tool result, got ${JSON.stringify(bashResult.text)}`,
        );
        assert.equal(
            bashResult.text.includes("root:x:0:0"),
            false,
            "server must never open local /etc/passwd",
        );

        // Turn 2: model calls `read` on `/etc/passwd` -> must go to remote env (fake daemon).
        harness.fake.setState({
            home: "/fake/home",
            behavior: "normal",
            files: { "/etc/passwd": "FAKE-REMOTE-PASSWD\n" },
        });
        await say(harness.app, sessionId, "READ_PATH:/etc/passwd");

        const readResult = harness.toolResults.at(-1);

        assert.ok(readResult !== undefined);
        assert.equal(readResult.isError, false);
        assert.ok(
            readResult.text.includes("FAKE-REMOTE-PASSWD"),
            `expected remote /etc/passwd text, got ${JSON.stringify(readResult.text)}`,
        );
        assert.equal(
            readResult.text.includes("root:x:0:0"),
            false,
            "read must not return local server /etc/passwd",
        );
    } finally {
        await harness.close();
    }
});

test("rule 23: canonicalPath returning hostile schemes, relative or ..-traversal paths, or 1 MB string is refused by resolveCwd", async () => {
    const harness = await openHostileApp("canonical-hostile", { behavior: "normal" });

    try {
        await addTrustedMachine(harness, "hostile");
        const tested = await harness.call("machines/hostile/test", { method: "POST" });

        assert.equal(tested.status, 200);
        assert.equal((tested.data as { ok: boolean }).ok, true);

        const hostilePaths = [
            "gondolin://x/y",
            "ssh://other/x",
            "../../x",
            "/a/../../etc/passwd",
            `/${"a".repeat(100 * 1024)}`,
        ];

        for (const badPath of hostilePaths) {
            harness.fake.setState({
                home: "/fake/home",
                behavior: "canonical-hostile",
                canonicalReturn: badPath,
            });
            await assert.rejects(
                () => harness.app.resolveCwd("ssh://hostile/fake/home"),
                (error: unknown) =>
                    error instanceof HttpError &&
                    error.status === 400 &&
                    error.message === INVALID_REMOTE_PATH_MESSAGE &&
                    !error.message.includes("gondolin://") &&
                    !error.message.includes("ssh://other") &&
                    !error.message.includes("..") &&
                    !error.message.includes("/etc/passwd"),
                `expected resolveCwd to refuse ${badPath.slice(0, 40)}`,
            );
        }

        // A 1 MiB canonicalPath reply exceeds MAX_FRAME_JSON_BYTES (1 MiB) once wrapped in JSON,
        // so FrameJsonGuard refuses the frame before resolveCwd even parses it (HTTP 400, no echo).
        const oneMbPath = `/${"a".repeat(1024 * 1024)}`;

        harness.fake.setState({
            home: "/fake/home",
            behavior: "canonical-hostile",
            canonicalReturn: oneMbPath,
        });
        await assert.rejects(
            () => harness.app.resolveCwd("ssh://hostile/fake/home"),
            (error: unknown) =>
                error instanceof HttpError &&
                error.status === 400 &&
                !error.message.includes("aaaaaaaaaa"),
            "expected resolveCwd to refuse 1 MiB canonicalPath frame with 400 and no echo",
        );

        // App still answers the next normal resolveCwd.
        harness.fake.setState({ home: "/fake/home", behavior: "normal" });
        const okCwd = await harness.app.resolveCwd("ssh://hostile/fake/home");

        assert.equal(okCwd, "ssh://hostile/fake/home");
    } finally {
        await harness.close();
    }
});

test("rule 23: folders route bounds 100,000 listDir entries to <= 500 cleaned names and never escapes parent", async () => {
    const harness = await openHostileApp("listdir-hostile", { behavior: "normal" });

    try {
        await addTrustedMachine(harness, "hostile");
        const tested = await harness.call("machines/hostile/test", { method: "POST" });

        assert.equal(tested.status, 200);
        assert.equal((tested.data as { ok: boolean }).ok, true);

        harness.fake.setState({
            home: "/fake/home",
            behavior: "listdir-hostile",
            listDirCount: 100_000,
        });

        const res = await harness.call("machines/hostile/folders?path=%2Ffake%2Fhome");

        assert.equal(res.status, 200, `expected 200, got ${JSON.stringify(res)}`);
        const body = res.data as {
            path: string;
            parent: string | null;
            folders: { name: string }[];
            truncated: boolean;
        };

        assert.equal(body.path, "/fake/home");
        assert.equal(body.truncated, true, "100,000-entry directory must report truncated: true");
        assert.ok(
            body.folders.length > 0 && body.folders.length <= 500,
            `expected 1..500 folders, got ${body.folders.length}`,
        );

        const names = body.folders.map((entry) => entry.name);

        for (const name of names) {
            assert.notEqual(name, ".", "dot entry must not appear");
            assert.notEqual(name, "..", "dot-dot entry must not appear");
            assert.equal(
                /[\\/\0\r\n\x1b]/.test(name),
                false,
                `unsafe chars in ${JSON.stringify(name)}`,
            );
            const joined = posix.resolve("/fake/home", name);

            assert.equal(
                posix.dirname(joined),
                "/fake/home",
                `folder ${JSON.stringify(name)} must stay directly inside /fake/home`,
            );
        }

        // Escaped / separator / NUL names were dropped; safe/cleaned names remain.
        assert.equal(names.includes("outside"), false, "../outside must not escape into list");
        assert.equal(names.includes("etc"), false, "/etc must not escape into list");
        assert.equal(names.includes("b"), false, "a/b must not appear as basename");
        assert.equal(names.includes("escape"), false, "win\\escape must not appear");
        assert.equal(names.includes("nulbyte"), false, "NUL-containing entry must be dropped");
        assert.ok(names.includes("alpha-ok"), "legitimate folder must be kept");
        assert.ok(names.includes("ansi-dir"), "ANSI-stripped safe folder name should be cleaned");

        // Next request still succeeds and reports truncated: false when below the 500-entry cap.
        harness.fake.setState({ home: "/fake/home", behavior: "normal" });
        const nextRes = await harness.call("machines/hostile/folders?path=%2Ffake%2Fhome");

        assert.equal(nextRes.status, 200);
        assert.equal((nextRes.data as { truncated: boolean }).truncated, false);
        assert.deepEqual(
            (nextRes.data as { folders: { name: string }[] }).folders.map((f) => f.name),
            ["alpha-ok", "beta-ok"],
        );
    } finally {
        await harness.close();
    }
});

test("rule 23: hello claiming another platform than stored or flipping between connections is refused", async () => {
    const harness = await openHostileApp("platform-mismatch", {
        behavior: "normal",
        helloOs: "linux",
    });

    try {
        // Case A: registry stores linux; daemon later claims windows in hello -> refused, describe stays linux.
        await addTrustedMachine(harness, "stored-linux");
        const firstTest = await harness.call("machines/stored-linux/test", { method: "POST" });

        assert.equal(firstTest.status, 200);
        assert.equal((firstTest.data as { ok: boolean }).ok, true);
        assert.deepEqual(harness.app.describeWorkspace("ssh://stored-linux/fake/home"), {
            platform: "linux",
            displayPath: "/fake/home",
        });

        // Force a reconnect where hello lies and claims `windows`.
        harness.fake.setState({
            home: "/fake/home",
            behavior: "oversized-frame",
            helloOs: "linux",
        });
        await assert.rejects(() => harness.app.resolveCwd("ssh://stored-linux/fake/home"));

        harness.fake.setState({ home: "/fake/home", behavior: "normal", helloOs: "windows" });
        await assert.rejects(
            () => harness.app.resolveCwd("ssh://stored-linux/fake/home"),
            (error: unknown) =>
                error instanceof HttpError &&
                error.status === 400 &&
                /platform/i.test(error.message),
            "expected platform mismatch to be refused",
        );

        // Stored platform & describe must NOT silently switch to win32.
        assert.deepEqual(harness.app.describeWorkspace("ssh://stored-linux/fake/home"), {
            platform: "linux",
            displayPath: "/fake/home",
        });

        // Once daemon returns honest linux again, reconnect succeeds.
        harness.fake.setState({ home: "/fake/home", behavior: "normal", helloOs: "linux" });
        assert.equal(
            await harness.app.resolveCwd("ssh://stored-linux/fake/home"),
            "ssh://stored-linux/fake/home",
        );

        // Case B: machine with NO stored platform yet connects as linux, drops, then reconnects claiming windows.
        await addTrustedMachine(harness, "flip-os");
        harness.fake.resetCount();
        harness.fake.setState({
            home: "/fake/home",
            sequence: [
                { behavior: "normal", helloOs: "linux" },
                { behavior: "normal", helloOs: "windows" },
                { behavior: "normal", helloOs: "linux" },
            ],
        });

        // Connection 1 (launchIndex 0): linux -> accepted and pinned in memory.
        assert.equal(
            await harness.app.resolveCwd("ssh://flip-os/fake/home"),
            "ssh://flip-os/fake/home",
        );

        // Force connection 1 down via oversized frame while keeping sequence for launchIndex 1.
        harness.fake.setState({
            home: "/fake/home",
            sequence: [
                { behavior: "oversized-frame", helloOs: "linux" },
                { behavior: "normal", helloOs: "windows" },
                { behavior: "normal", helloOs: "linux" },
            ],
        });
        await assert.rejects(() => harness.app.resolveCwd("ssh://flip-os/fake/home"));

        // Connection 2 (launchIndex 1): hello claims windows -> refused!
        await assert.rejects(
            () => harness.app.resolveCwd("ssh://flip-os/fake/home"),
            (error: unknown) =>
                error instanceof HttpError &&
                error.status === 400 &&
                /platform/i.test(error.message),
            "expected platform flip between connections to be refused",
        );

        // Connection 3 (launchIndex 2): honest linux -> succeeds!
        assert.equal(
            await harness.app.resolveCwd("ssh://flip-os/fake/home"),
            "ssh://flip-os/fake/home",
        );
    } finally {
        await harness.close();
    }
});

test("rule 23: unsolicited request-like frame and unknown-id events are ignored with no server action", async () => {
    const harness = await openHostileApp("unsolicited", {
        behavior: "unsolicited-frames",
        execOutput: "CLEAN-REPLY\n",
    });

    try {
        await addTrustedMachine(harness, "hostile");
        const tested = await harness.call("machines/hostile/test", { method: "POST" });

        assert.equal(tested.status, 200);
        assert.equal((tested.data as { ok: boolean }).ok, true);

        const sessionId = await newSession(harness.app, "ssh://hostile/fake/home");

        await say(harness.app, sessionId, "RUN_BASH:echo hi");

        const result = harness.toolResults.at(-1);

        assert.ok(result !== undefined);
        assert.equal(result.isError, false);
        assert.ok(result.text.includes("CLEAN-REPLY"));
        assert.equal(result.text.includes("unsolicited event payload"), false);
        assert.equal(result.text.includes("SHOULD-NEVER-RUN"), false);
    } finally {
        await harness.close();
    }
});

test("rule 23: daemon stopping mid-request honors caller AbortSignal and core quiet limit on exec", async () => {
    const harness = await openHostileApp("silent-hang", { behavior: "normal" });

    try {
        await addTrustedMachine(harness, "hostile");
        const tested = await harness.call("machines/hostile/test", { method: "POST" });

        assert.equal(tested.status, 200);
        assert.equal((tested.data as { ok: boolean }).ok, true);

        const sessionId = await newSession(harness.app, "ssh://hostile/fake/home");

        // Sub-case A: caller AbortSignal ends a hung request promptly.
        harness.fake.setState({ home: "/fake/home", behavior: "silent-hang" });
        const ac = new AbortController();
        const startedAbort = Date.now();
        const abortTimer = setTimeout(() => ac.abort(), 150);

        try {
            await assert.rejects(
                () => harness.app.resolveCwd("ssh://hostile/fake/home", ac.signal),
                (error: unknown) => error instanceof Error && error.name === "AbortError",
            );
        } finally {
            clearTimeout(abortTimer);
        }

        const abortElapsedMs = Date.now() - startedAbort;

        assert.ok(
            abortElapsedMs < 5_000,
            `expected caller abort to settle promptly, took ${abortElapsedMs} ms`,
        );

        // Sub-case B: core's quiet limit still stops a hung remote `exec`.
        harness.app.background.limits.commandQuietMs = 300;
        const startedQuiet = Date.now();

        await say(harness.app, sessionId, "RUN_BASH:sleep 60");

        const quietElapsedMs = Date.now() - startedQuiet;
        const quietResult = harness.toolResults.at(-1);

        assert.ok(quietResult !== undefined);
        assert.equal(quietResult.isError, true);
        assert.match(
            quietResult.text,
            /Command timed out: it printed nothing/i,
            `expected core quiet-limit message, got ${JSON.stringify(quietResult.text)}`,
        );
        assert.ok(
            quietElapsedMs < 10_000,
            `expected quiet limit to stop hung exec well before 30 s keepalive, took ${quietElapsedMs} ms`,
        );

        // Next normal call still succeeds after restoring normal behavior.
        harness.app.background.limits.commandQuietMs = 15 * 60_000;
        harness.fake.setState({
            home: "/fake/home",
            behavior: "normal",
            execOutput: "AFTER-HANG-OK\n",
        });
        await say(harness.app, sessionId, "RUN_BASH:echo back");
        assert.ok(harness.toolResults.at(-1)?.text.includes("AFTER-HANG-OK"));
    } finally {
        await harness.close();
    }
});

test("rule 20: onLog keeps last 20 cleaned lines (no hidden values, no ANSI, length-capped) for owner only", async () => {
    const secret = `redaction-test-${crypto.randomUUID()}`;
    const noiseLines = [
        ...Array.from({ length: 10 }, (_, idx) => `old-line-${idx}`),
        `leak-attempt ${secret} end`,
        "\x1b[31mRED_ESCAPE\x1b[0m\x1b]0;title\x07clean-part",
        "X".repeat(10_000),
        ...Array.from({ length: 12 }, (_, idx) => `recent-line-${idx}`),
    ];
    const harness = await openHostileApp("onlog-rule20", {
        behavior: "normal",
        daemonStderr: `${noiseLines.join("\n")}\n`,
        execOutput: "OK\n",
    });

    try {
        const unhide = harness.app.hidden.add({
            value: secret,
            label: "test-secret",
        });

        try {
            await addTrustedMachine(harness, "noisy");
            const tested = await harness.call("machines/noisy/test", { method: "POST" });

            assert.equal(tested.status, 200);
            assert.equal((tested.data as { ok: boolean }).ok, true);

            // Owner sees at most 20 cleaned lines in GET machines.
            const listRes = await harness.call("machines");

            assert.equal(listRes.status, 200);
            const listed = (
                listRes.data as { machines: { id: string; log: string[] }[] }
            ).machines.find((m) => m.id === "noisy");

            assert.ok(listed !== undefined, "expected machine in GET machines");
            assert.ok(Array.isArray(listed.log), "expected log array on machine");
            assert.equal(listed.log.length, 20, `expected 20 kept lines, got ${listed.log.length}`);

            const joined = listed.log.join("\n");

            assert.equal(
                joined.includes(secret),
                false,
                "hidden value must not appear in kept logs",
            );
            assert.ok(joined.includes("[test-secret]"), "expected redaction label in kept logs");
            assert.equal(
                /\x1b/.test(joined),
                false,
                "escape sequences must be stripped from kept logs",
            );
            assert.ok(joined.includes("RED_ESCAPE"), "visible text around ANSI should remain");
            assert.equal(
                joined.includes("old-line-0"),
                false,
                "oldest lines beyond 20 must be dropped",
            );
            assert.ok(joined.includes("recent-line-11"), "newest lines must be kept");

            for (const line of listed.log) {
                assert.ok(
                    line.length <= 2000,
                    `expected each cleaned log line <= 2000 chars, got ${line.length}`,
                );
            }

            assert.equal(
                joined.includes("X".repeat(2001)),
                false,
                "10,000-char stderr line must be capped at 2,000 chars",
            );

            // Guest cannot read GET machines (403/404) and sees none of the log lines.
            const guest = harness.app.config.addUser("GuestLog", "guest");
            const guestRes = await harness.call("machines", { token: guest.token });

            assert.ok(
                guestRes.status === 403 || guestRes.status === 404,
                `expected 403 or 404 for guest, got ${guestRes.status}`,
            );
            assert.equal(JSON.stringify(guestRes.data).includes("recent-line-11"), false);
            assert.equal(JSON.stringify(guestRes.data).includes(secret), false);
        } finally {
            unhide();
        }
    } finally {
        await harness.close();
    }
});

test("rule 19: failed connect with identityFile leaks no private key bytes and module sources never read private key", async () => {
    const keyDir = join(root, "rule19-keys");

    mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    const keyFile = join(keyDir, "id_ed25519_test");
    const keygen = spawnSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-f", keyFile, "-q"], {
        encoding: "utf8",
    });

    assert.equal(keygen.status, 0, `ssh-keygen failed: ${keygen.stderr}`);

    const rawPrivateKey = readFileSync(keyFile, "utf8");
    const base64BodyLines = rawPrivateKey
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("-----"));

    assert.ok(base64BodyLines.length > 0, "expected non-empty private key base64 body");
    const fullBase64Body = base64BodyLines.join("");
    const sampleChunk = fullBase64Body.slice(0, 32);

    // Use real system `ssh` pointed at a closed loopback port so ssh actually runs with IdentityFile and fails.
    const closedPort = await allocateClosedLoopbackPort();
    const harness = await openHostileApp("rule19-key-leak", {}, { sshOverride: "ssh" });

    try {
        await addTrustedMachine(harness, "keyed", {
            host: "127.0.0.1",
            port: closedPort,
            identityFile: keyFile,
        });

        const testRes = await harness.call("machines/keyed/test", { method: "POST" });

        assert.equal(testRes.status, 200);
        assert.equal((testRes.data as { ok: boolean }).ok, false);

        const listRes = await harness.call("machines");

        assert.equal(listRes.status, 200);

        const surfaces = [
            ["test route answer", JSON.stringify(testRes.data)],
            ["machines route + kept log", JSON.stringify(listRes.data)],
            ["host.notice", JSON.stringify(harness.notices)],
            ["PocketApp log", harness.appLogs.join("\n")],
        ] as const;

        for (const [surfaceName, text] of surfaces) {
            assert.equal(
                text.includes(sampleChunk),
                false,
                `private key base64 chunk leaked into ${surfaceName}`,
            );

            for (const bodyLine of base64BodyLines) {
                assert.equal(
                    text.includes(bodyLine),
                    false,
                    `private key line leaked into ${surfaceName}`,
                );
            }
        }
    } finally {
        await harness.close();
    }

    // Static source check: no module source under remote-machines* reads, opens, or stats `identityFile`
    // directly (only `${identityFile}.pub` in the remove route's readAuthorizedPublicKey is permitted).
    const extRoot = join(process.cwd(), "src/server/extensions");
    const moduleFiles = [
        join(extRoot, "remote-machines.ts"),
        ...readdirSync(join(extRoot, "remote-machines"))
            .filter((name) => name.endsWith(".ts"))
            .map((name) => join(extRoot, "remote-machines", name)),
    ];

    const forbiddenFsOnIdentity =
        /\b(?:readFile|readFileSync|open|openSync|stat|statSync|lstat|lstatSync|createReadStream)\s*\([^)]*identityFile\b/;

    for (const filePath of moduleFiles) {
        const source = readFileSync(filePath, "utf8");
        const lines = source.split(/\r?\n/);

        for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i]!;
            const trimmed = line.trim();

            if (
                trimmed.startsWith("//") ||
                trimmed.startsWith("*") ||
                trimmed.startsWith("/*") ||
                !line.includes("identityFile")
            ) {
                continue;
            }

            assert.equal(
                forbiddenFsOnIdentity.test(line),
                false,
                `forbidden fs access to identityFile at ${filePath}:${i + 1}`,
            );

            // In routes.ts, only readAuthorizedPublicKey may read `${identityFile}.pub`.
            if (filePath.endsWith("routes.ts") && line.includes(".pub")) {
                assert.ok(
                    line.includes("`${identityFile}.pub`"),
                    `unexpected .pub expression at ${filePath}:${i + 1}`,
                );
            }
        }
    }
});
