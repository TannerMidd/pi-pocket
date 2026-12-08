// M6 slice 2: Bounded inert human-owner SSH terminal manager unit + real user-mode sshd tests.
// Uses only mocked openTerminal handles and a disposable 127.0.0.1 user-mode sshd fixture.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { HttpError } from "../src/server/errors.ts";
import {
    HostKeyChangedError,
    HostKeyUnknownError,
    hostKeyAlias,
    RemoteError,
    type RemoteTerminalHandle,
    type RemoteTerminalOpenOptions,
} from "../src/server/extensions/remote-machines/connections.ts";
import { MachineRegistry } from "../src/server/extensions/remote-machines/registry.ts";
import {
    createRemoteMachinesRuntime,
    type RemoteMachinesRuntime,
} from "../src/server/extensions/remote-machines/runtime.ts";
import {
    DEFAULT_TERMINAL_COLS,
    DEFAULT_TERMINAL_MAX_INPUT_BYTES,
    DEFAULT_TERMINAL_ROWS,
    RemoteTerminalManager,
    sanitizeTerminalOutput,
    TERMINAL_FIXED_ENV,
    type TerminalOpenRequest,
    type TerminalOpenResult,
    type TerminalSessionAuth,
} from "../src/server/extensions/remote-machines/terminal.ts";
import { cleanRemoteText } from "../src/server/extensions/remote-machines/text.ts";
import { type SshdFixture, startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-pocket-remote-terminal-")));
const currentUser = userInfo().username;
const hostArch = process.arch === "arm64" ? "arm64" : "x64";
const sshdResult = await startSshdOrSkip({ baseDir: tempRoot });
const sshdSkip = sshdResult.skip;
const sshd = sshdResult.fixture;

after(async () => {
    await sshd?.stop();

    try {
        rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        // Best-effort temp cleanup.
    }
});

interface FakeTerminalController {
    readonly handle: RemoteTerminalHandle;
    readonly writes: string[];
    readonly resizes: { readonly cols: number; readonly rows: number }[];
    closed: boolean;
    emit(text: string | Uint8Array): void;
    exit(code?: number): void;
}

function createFakeTerminal(onData: (bytes: Uint8Array) => void): FakeTerminalController {
    const writes: string[] = [];
    const resizes: { readonly cols: number; readonly rows: number }[] = [];
    let resolveExit!: (code: number) => void;
    let settled = false;
    const exited = new Promise<number>((resolve) => {
        resolveExit = resolve;
    });

    const controller: FakeTerminalController = {
        writes,
        resizes,
        closed: false,
        emit(text) {
            onData(typeof text === "string" ? Buffer.from(text, "utf8") : text);
        },
        exit(code = 0) {
            if (!settled) {
                settled = true;
                resolveExit(code);
            }
        },
        handle: {
            pid: 4242,
            exited,
            write(data) {
                writes.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
            },
            resize(cols, rows) {
                resizes.push({ cols, rows });
            },
            close() {
                controller.closed = true;
                controller.exit(0);
            },
        },
    };

    return controller;
}

function makeMockRuntime(
    openTerminal?: (
        id: string,
        options: RemoteTerminalOpenOptions,
    ) => Promise<RemoteTerminalHandle>,
    redact: (text: string) => string = (text) => text,
): Pick<RemoteMachinesRuntime, "connections" | "redact" | "cleanText"> {
    const connections =
        openTerminal === undefined
            ? undefined
            : ({ openTerminal } as unknown as ReturnType<RemoteMachinesRuntime["connections"]>);

    return {
        connections: () => connections,
        redact,
        cleanText: (text) => cleanRemoteText(text, redact),
    };
}

function openReq(overrides: Partial<TerminalOpenRequest> = {}): TerminalOpenRequest {
    return {
        machineId: "box",
        ownerId: "owner-1",
        pinKey: "pin-1",
        cwd: "/tmp",
        platform: "linux",
        cols: DEFAULT_TERMINAL_COLS,
        rows: DEFAULT_TERMINAL_ROWS,
        assertAuthorized: () => {},
        ...overrides,
    };
}

function authOf(
    opened: Extract<TerminalOpenResult, { readonly ok: true }>,
    overrides: Partial<TerminalSessionAuth> = {},
): TerminalSessionAuth {
    return {
        machineId: opened.machineId,
        ownerId: "owner-1",
        pinKey: "pin-1",
        sessionId: opened.sessionId,
        capability: opened.capability,
        assertAuthorized: () => {},
        ...overrides,
    };
}

function httpStatus(status: number): (error: unknown) => boolean {
    return (error: unknown) => error instanceof HttpError && error.status === status;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function seedSshMachine(dataDir: string, id: string, fixture: SshdFixture): Promise<void> {
    const remoteDir = join(dataDir, "x.pocket-remote");
    const registry = new MachineRegistry(remoteDir);

    await registry.add({
        id,
        name: `Machine ${id}`,
        host: "127.0.0.1",
        port: fixture.port,
        user: currentUser,
        identityFile: fixture.userKeyFile,
    });
    await registry.setPlatform(id, { platform: "linux", arch: hostArch, home: fixture.home });

    const pub = readFileSync(`${fixture.hostKeyFile}.pub`, "utf8").trim();

    writeFileSync(join(remoteDir, "known_hosts"), `${hostKeyAlias(id)} ${pub}\n`, { mode: 0o600 });
}

describe("remote terminal sanitizer and manager unit tests", () => {
    test("sanitizeTerminalOutput strips escapes, controls, bidi, Tailscale URLs, and redacts hidden values", () => {
        const redact = (value: string): string => value.replaceAll("TOP_SECRET_99", "[redacted]");
        const raw = [
            "\x1b[31mred\x1b[0m",
            "\x1b]0;Evil Title\x07",
            "\x1b]52;c;SGVsbG8=\x1b\\",
            "\x1bP1$r0m\x1b\\",
            "\x9b1;32mC1\x9b0m",
            "\x1b(B\x1b7plain\x1b8",
            " \tcol2\r\nline2\rline3",
            " \u202ebidi\u2066\u2028\u2029\x00\x07\x08\x7f ",
            "TOP_\x1b[31mSECRET_99 ",
            "https://login.tailscale.com/a/abc\x1b[0mdef1234",
        ].join("");
        const out = sanitizeTerminalOutput(raw, redact);

        assert.equal(
            out,
            "redC1plain \tcol2\nline2\nline3 bidi [redacted] [tailscale-check-url-redacted]",
        );
        assert.ok(!out.includes("\x1b"));
        assert.ok(!out.includes("TOP_SECRET_99"));
        assert.ok(!out.includes("login.tailscale.com"));
    });

    test("streaming chunks carry split escape sequences cleanly across boundaries", async () => {
        let ctrl!: FakeTerminalController;
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (_id, options) => {
                ctrl = createFakeTerminal(options.onData);

                return ctrl.handle;
            }),
        );
        const opened = await manager.open(openReq());

        assert.equal(opened.ok, true);
        ctrl.emit("hi \x1b[");
        ctrl.emit("31mworld\x1b[0m \x1b]0;title\x1b");
        ctrl.emit("\\done\x1b(");
        ctrl.emit("B!\r\n");

        const read = await manager.read({ ...authOf(opened), afterSeq: opened.nextSeq, waitMs: 0 });

        assert.equal(read.output, "hi world done!\n");
        assert.ok(!read.output.includes("31m"));
        assert.ok(!read.output.includes("title"));
        manager.terminateAll();
    });

    test("non-POSIX platforms and daemon not_supported return unavailable; host-key errors rethrow", async () => {
        let openCalls = 0;
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async () => {
                openCalls += 1;

                throw new RemoteError({
                    code: openCalls === 1 ? "not_supported" : "ENOTSUP",
                    message: "PTY \x1b[31mnot supported\x1b[0m",
                });
            }),
        );

        for (const platform of ["win32", "windows", "freebsd"]) {
            const res = await manager.open(openReq({ machineId: "win", cwd: "C:/work", platform }));

            assert.equal(res.ok, false);
            assert.equal(res.kind, "unavailable");
        }

        assert.equal(openCalls, 0);

        for (const expectedCalls of [1, 2]) {
            const unsupported = await manager.open(openReq());

            assert.equal(unsupported.ok, false);
            assert.equal(unsupported.kind, "unavailable");
            assert.equal(unsupported.reason, "PTY not supported");
            assert.equal(openCalls, expectedCalls);
            assert.equal(manager.activeCount(), 0);
        }

        const changedManager = new RemoteTerminalManager(
            makeMockRuntime(async () => {
                throw new HostKeyChangedError("host key changed");
            }),
        );

        await assert.rejects(() => changedManager.open(openReq()), HostKeyChangedError);

        const unknownManager = new RemoteTerminalManager(
            makeMockRuntime(async () => {
                throw new HostKeyUnknownError("host key unknown");
            }),
        );

        await assert.rejects(() => unknownManager.open(openReq()), HostKeyUnknownError);
    });

    test("production default passes argv: undefined and env: { TERM: 'dumb' }; post-open auth failure closes PTY", async () => {
        let captured: RemoteTerminalOpenOptions | undefined;
        let ctrl!: FakeTerminalController;
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (_id, options) => {
                captured = options;
                ctrl = createFakeTerminal(options.onData);

                return ctrl.handle;
            }),
        );
        const opened = await manager.open(openReq({ cwd: "/home/dev", cols: 90, rows: 30 }));

        assert.equal(opened.ok, true);
        assert.equal(captured?.argv, undefined);
        assert.deepEqual(captured?.env, TERMINAL_FIXED_ENV);
        assert.equal(captured?.cwd, "/home/dev");
        assert.equal(captured?.cols, 90);
        assert.equal(captured?.rows, 30);

        manager.close(authOf(opened));

        let authChecks = 0;

        await assert.rejects(
            () =>
                manager.open(
                    openReq({
                        assertAuthorized: () => {
                            authChecks += 1;

                            if (authChecks >= 2) {
                                throw new HttpError(403, "Owner auth revoked");
                            }
                        },
                    }),
                ),
            httpStatus(403),
        );

        assert.equal(ctrl.closed, true);
        assert.equal(manager.activeCount(), 0);
        assert.equal(manager.hasActiveMachine("box"), false);
    });

    test("capability binding enforces 404 on mismatch and kills session with 409 on pinKey change", async () => {
        let ctrl!: FakeTerminalController;
        const activeEvents: string[] = [];
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (_id, options) => {
                ctrl = createFakeTerminal(options.onData);

                return ctrl.handle;
            }),
            {
                onActiveChanged: (machineId) => {
                    activeEvents.push(`${machineId}:${manager.hasActiveMachine(machineId)}`);
                },
            },
        );
        const opened = await manager.open(openReq({ pinKey: "pin-v1" }));

        assert.equal(opened.ok, true);
        assert.deepEqual(activeEvents, ["box:true"]);

        const baseAuth = authOf(opened, { pinKey: "pin-v1" });

        for (const badAuth of [
            { ...baseAuth, capability: "0".repeat(64) },
            { ...baseAuth, capability: "short" },
            { ...baseAuth, ownerId: "owner-2" },
            { ...baseAuth, machineId: "other-box" },
            { ...baseAuth, sessionId: "deadbeef" },
        ]) {
            await assert.rejects(
                () => manager.read({ ...badAuth, afterSeq: 0, waitMs: 0 }),
                httpStatus(404),
            );
        }

        assert.equal(ctrl.closed, false);
        assert.equal(manager.activeCount(), 1);

        await assert.rejects(
            () => manager.read({ ...baseAuth, pinKey: "pin-v2", afterSeq: 0, waitMs: 0 }),
            httpStatus(409),
        );

        assert.equal(ctrl.closed, true);
        assert.equal(manager.activeCount(), 0);
        assert.equal(manager.hasActiveMachine("box"), false);
        assert.deepEqual(activeEvents, ["box:true", "box:false"]);

        await assert.rejects(
            () => manager.read({ ...baseAuth, afterSeq: 0, waitMs: 0 }),
            httpStatus(404),
        );
    });

    test("enforces input/dimension caps, rolling output truncation, chunk pagination, and concurrency caps", async () => {
        const ctrls = new Map<string, FakeTerminalController>();
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (id, options) => {
                const ctrl = createFakeTerminal(options.onData);

                ctrls.set(id, ctrl);

                return ctrl.handle;
            }),
            { maxOutputBytes: 32, maxChunkBytes: 12, maxPerMachine: 1, maxTotal: 2 },
        );

        await assert.rejects(() => manager.open(openReq({ cols: 19 })), httpStatus(400));
        await assert.rejects(() => manager.open(openReq({ rows: 61 })), httpStatus(400));

        const open1 = await manager.open(openReq({ machineId: "m1" }));

        assert.equal(open1.ok, true);

        const auth1 = authOf(open1);

        await assert.rejects(() => manager.open(openReq({ machineId: "m1" })), httpStatus(429));

        const open2 = await manager.open(openReq({ machineId: "m2" }));

        assert.equal(open2.ok, true);
        await assert.rejects(() => manager.open(openReq({ machineId: "m3" })), httpStatus(429));

        const maxInput = "a".repeat(DEFAULT_TERMINAL_MAX_INPUT_BYTES);

        assert.equal(
            manager.writeInput({ ...auth1, data: maxInput }).acceptedBytes,
            DEFAULT_TERMINAL_MAX_INPUT_BYTES,
        );
        assert.throws(
            () => manager.writeInput({ ...auth1, data: `${maxInput}x` }),
            httpStatus(413),
        );
        assert.throws(() => manager.writeInput({ ...auth1, data: "" }), httpStatus(400));
        assert.throws(() => manager.resize({ ...auth1, cols: 201, rows: 24 }), httpStatus(400));

        const ctrl1 = ctrls.get("m1")!;

        ctrl1.emit("0123456789abcdefghijklmnopqrstuvwxyz€€€€");

        const chunk1 = await manager.read({ ...auth1, afterSeq: 0, waitMs: 0 });
        const chunk2 = await manager.read({ ...auth1, afterSeq: chunk1.nextSeq, waitMs: 0 });
        const chunk3 = await manager.read({ ...auth1, afterSeq: chunk2.nextSeq, waitMs: 0 });
        const combined = `${chunk1.output}${chunk2.output}${chunk3.output}`;

        assert.equal(chunk1.truncated, true);
        assert.ok(Buffer.byteLength(chunk1.output, "utf8") <= 12);
        assert.equal(chunk2.truncated, false);
        assert.equal(chunk3.truncated, false);
        assert.ok(combined.endsWith("€€€€"));
        assert.ok(!combined.includes("\ufffd"));

        ctrl1.emit("BYE");
        ctrl1.exit(7);
        await delay(10);

        assert.equal(manager.hasActiveMachine("m1"), false);
        assert.equal(manager.activeCount(), 1);
        assert.throws(() => manager.writeInput({ ...auth1, data: "x" }), httpStatus(409));

        const finalRead = await manager.read({ ...auth1, afterSeq: chunk3.nextSeq, waitMs: 0 });

        assert.equal(finalRead.closed, true);
        assert.equal(finalRead.exitCode, 7);
        assert.equal(finalRead.output, "BYE");
        manager.terminateAll();
    });

    test("idle timeout fires despite read() polling, while writeInput() and resize() reset it", async () => {
        let ctrl!: FakeTerminalController;
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (_id, options) => {
                ctrl = createFakeTerminal(options.onData);

                return ctrl.handle;
            }),
            { idleTimeoutMs: 80, maxLifetimeMs: 10_000 },
        );
        const opened = await manager.open(openReq());

        assert.equal(opened.ok, true);

        const auth = authOf(opened);

        await delay(45);
        manager.writeInput({ ...auth, data: "a" });
        await delay(45);
        manager.resize({ ...auth, cols: 100, rows: 30 });
        await delay(45);
        assert.equal(manager.activeCount(), 1);
        assert.equal(ctrl.closed, false);

        for (let i = 0; i < 4; i += 1) {
            await delay(25);

            if (manager.activeCount() === 0) {
                break;
            }

            try {
                await manager.read({ ...auth, afterSeq: 0, waitMs: 0 });
            } catch {
                break;
            }
        }

        assert.equal(ctrl.closed, true);
        assert.equal(manager.activeCount(), 0);
        await assert.rejects(
            () => manager.read({ ...auth, afterSeq: 0, waitMs: 0 }),
            httpStatus(404),
        );
    });

    test("terminateMachine, terminateActive, and terminateAll isolate and clean up sessions", async () => {
        const ctrls = new Map<string, FakeTerminalController>();
        const activeEvents: string[] = [];
        const manager = new RemoteTerminalManager(
            makeMockRuntime(async (id, options) => {
                const ctrl = createFakeTerminal(options.onData);

                ctrls.set(id, ctrl);

                return ctrl.handle;
            }),
            {
                maxTotal: 4,
                onActiveChanged: (machineId) => {
                    activeEvents.push(`${machineId}:${manager.hasActiveMachine(machineId)}`);
                },
            },
        );
        const openA = await manager.open(openReq({ machineId: "mA" }));
        const openB = await manager.open(openReq({ machineId: "mB" }));

        assert.equal(openA.ok, true);
        assert.equal(openB.ok, true);

        manager.terminateMachine("mA");
        assert.equal(ctrls.get("mA")?.closed, true);
        assert.equal(ctrls.get("mB")?.closed, false);
        assert.equal(manager.hasActiveMachine("mA"), false);
        assert.equal(manager.hasActiveMachine("mB"), true);

        manager.terminateActive();
        assert.equal(ctrls.get("mB")?.closed, true);
        assert.equal(manager.activeCount(), 0);

        const reopened = await manager.open(openReq({ machineId: "mA" }));

        assert.equal(reopened.ok, true);
        assert.equal(manager.activeCount(), 1);

        manager.terminateAll();
        assert.equal(manager.activeCount(), 0);
        assert.ok(activeEvents.includes("mA:true"));
        assert.ok(activeEvents.includes("mA:false"));

        await assert.rejects(
            () => manager.open(openReq({ machineId: "mA" })),
            (error: unknown) => error instanceof Error && error.name === "AbortError",
        );
    });
});

describe("real user-level loopback sshd + pi-env terminal integration", () => {
    const echoFixtureArgv = [
        "/bin/sh",
        "-c",
        "printf READY\\n; while IFS= read -r line; do printf 'ECHO:%s\\n' \"$line\"; done",
    ];

    test("opens real PTY over pinned sshd, reads/writes inert redacted output, resizes, and closes cleanly", async (t) => {
        if (sshdSkip !== undefined || sshd === undefined) {
            t.skip(sshdSkip ?? "sshd unavailable");

            return;
        }

        const dataDir = join(tempRoot, "sshd-echo");

        mkdirSync(dataDir, { recursive: true });
        await seedSshMachine(dataDir, "box", sshd);

        const secretValue = "SUPER_SECRET_TOKEN_7741";
        const runtime = createRemoteMachinesRuntime({
            dataDir,
            redactHidden: (text) => text.replaceAll(secretValue, "[redacted]"),
        });
        const activeTransitions: string[] = [];
        const manager = new RemoteTerminalManager(runtime, {
            fixedArgv: echoFixtureArgv,
            onActiveChanged: (machineId) => {
                activeTransitions.push(`${machineId}:${manager.hasActiveMachine(machineId)}`);
            },
        });

        try {
            const opened = await manager.open(openReq({ cwd: sshd.home, pinKey: "pin-real-1" }));

            assert.equal(opened.ok, true);
            assert.equal(manager.activeCount(), 1);
            assert.equal(manager.hasActiveMachine("box"), true);

            const auth = authOf(opened, { pinKey: "pin-real-1" });
            let seq = opened.nextSeq;
            let text = opened.output;
            const readyDeadline = Date.now() + 10_000;

            while (!text.includes("READY") && Date.now() < readyDeadline) {
                const chunk = await manager.read({ ...auth, afterSeq: seq, waitMs: 500 });

                text += chunk.output;
                seq = chunk.nextSeq;
            }

            assert.ok(text.includes("READY"), `expected READY in ${JSON.stringify(text)}`);

            const payload = `hello \x1b[31mworld\x1b[0m ${secretValue}\n`;

            assert.equal(
                manager.writeInput({ ...auth, data: payload }).acceptedBytes,
                Buffer.byteLength(payload, "utf8"),
            );

            let echoText = "";
            const echoDeadline = Date.now() + 10_000;

            while (!echoText.includes("ECHO:hello world [redacted]") && Date.now() < echoDeadline) {
                const chunk = await manager.read({ ...auth, afterSeq: seq, waitMs: 500 });

                echoText += chunk.output;
                seq = chunk.nextSeq;
            }

            assert.ok(
                echoText.includes("ECHO:hello world [redacted]"),
                `expected inert redacted echo in ${JSON.stringify(echoText)}`,
            );
            assert.ok(!echoText.includes("\x1b"));
            assert.ok(!echoText.includes(secretValue));

            assert.deepEqual(manager.resize({ ...auth, cols: 100, rows: 30 }), {
                ok: true,
                machineId: "box",
                sessionId: opened.sessionId,
                cols: 100,
                rows: 30,
            });
            assert.equal(manager.close(auth).closed, true);
            assert.equal(manager.activeCount(), 0);
            assert.equal(manager.hasActiveMachine("box"), false);
            assert.deepEqual(activeTransitions, ["box:true", "box:false"]);

            await assert.rejects(
                () => manager.read({ ...auth, afterSeq: seq, waitMs: 0 }),
                httpStatus(404),
            );
        } finally {
            manager.terminateAll();
            runtime.close();
        }
    });

    test("terminateMachine cleans up live real PTY session on trust or config invalidation", async (t) => {
        if (sshdSkip !== undefined || sshd === undefined) {
            t.skip(sshdSkip ?? "sshd unavailable");

            return;
        }

        const dataDir = join(tempRoot, "sshd-invalidate");

        mkdirSync(dataDir, { recursive: true });
        await seedSshMachine(dataDir, "box", sshd);

        const runtime = createRemoteMachinesRuntime({ dataDir });
        const manager = new RemoteTerminalManager(runtime, { fixedArgv: echoFixtureArgv });

        try {
            const opened = await manager.open(openReq({ cwd: sshd.home, pinKey: "pin-real-2" }));

            assert.equal(opened.ok, true);
            assert.equal(manager.activeCount(), 1);
            assert.equal(manager.hasActiveMachine("box"), true);

            manager.terminateMachine("box", "Host key trust changed.");

            assert.equal(manager.activeCount(), 0);
            assert.equal(manager.hasActiveMachine("box"), false);

            await assert.rejects(
                () =>
                    manager.read({
                        ...authOf(opened, { pinKey: "pin-real-2" }),
                        afterSeq: 0,
                        waitMs: 0,
                    }),
                httpStatus(404),
            );
        } finally {
            manager.terminateAll();
            runtime.close();
        }
    });
});
