// M6 slice 1: Bounded fixed-request SSH loopback port preview unit + real user-mode sshd tests.
// Uses only disposable 127.0.0.1 listeners and a local user-mode sshd fixture; zero real hosts,
// external auth, or non-loopback listeners.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import {
    createServer as createHttpServer,
    type IncomingHttpHeaders,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from "node:http";
import { createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { HttpError } from "../src/server/errors.ts";
import {
    HostKeyChangedError,
    HostKeyUnknownError,
    hostKeyAlias,
    RemoteError,
    type RemoteProcessHandle,
    type RemoteProcessOpenOptions,
} from "../src/server/extensions/remote-machines/connections.ts";
import {
    buildLoopbackPreviewArgv,
    DEFAULT_PREVIEW_CONNECT_TIMEOUT_SEC,
    DEFAULT_PREVIEW_MAX_BODY_BYTES,
    DEFAULT_PREVIEW_MAX_HEADER_BYTES,
    formatLoopbackPreviewRequest,
    LOOPBACK_PREVIEW_SANITIZED_ENV,
    LoopbackPreviewManager,
    parseLoopbackHttpResponse,
    validateLoopbackPort,
} from "../src/server/extensions/remote-machines/loopback-preview.ts";
import { MachineRegistry } from "../src/server/extensions/remote-machines/registry.ts";
import {
    createRemoteMachinesRuntime,
    type RemoteMachinesRuntime,
} from "../src/server/extensions/remote-machines/runtime.ts";
import { cleanRemoteText } from "../src/server/extensions/remote-machines/text.ts";
import { findExecutable, type SshdFixture, startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-pocket-loopback-preview-")));
const currentUser = userInfo().username;
const hostArch = process.arch === "arm64" ? "arm64" : "x64";

const curlPath = findExecutable("curl");
const sshdResult =
    curlPath === undefined
        ? { skip: "curl not found on PATH" }
        : await startSshdOrSkip({ baseDir: tempRoot });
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

function rawHttp(headers: string, body: string | Uint8Array = ""): Uint8Array {
    const headBuf = Buffer.from(headers, "latin1");
    const bodyBuf = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);

    return Buffer.concat([headBuf, bodyBuf]);
}

function makeMockRuntime(
    openProcess?: (id: string, options: RemoteProcessOpenOptions) => Promise<RemoteProcessHandle>,
    redact: (text: string) => string = (text) => text,
): Pick<RemoteMachinesRuntime, "connections" | "redact" | "cleanText"> {
    const connections =
        openProcess === undefined
            ? undefined
            : ({
                  openProcess,
              } as unknown as ReturnType<RemoteMachinesRuntime["connections"]>);

    return {
        connections: () => connections,
        redact,
        cleanText: (text: string) => cleanRemoteText(text, redact),
    };
}

async function startDisposableHttpServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{
    readonly port: number;
    readonly server: Server;
    readonly close: () => Promise<void>;
}> {
    const server = createHttpServer((req, res) => {
        handler(req, res);
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });

    const address = server.address();

    assert.ok(address !== null && typeof address !== "string");

    return {
        port: address.port,
        server,
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

async function startDisposableTcpServer(
    onSocket: (socket: Socket) => void,
): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
    const sockets = new Set<Socket>();
    const server: NetServer = createNetServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => {
            sockets.delete(socket);
        });
        socket.on("error", () => {});
        onSocket(socket);
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });

    const address = server.address();

    assert.ok(address !== null && typeof address !== "string");

    return {
        port: address.port,
        close: async () => {
            for (const socket of sockets) {
                socket.destroy();
            }

            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

async function allocateClosedPort(): Promise<number> {
    const server = createNetServer();

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });

    const address = server.address();

    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.ok(address !== null && typeof address !== "string");

    return address.port;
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
    await registry.setPlatform(id, {
        platform: "linux",
        arch: hostArch,
        home: fixture.home,
    });

    const pub = readFileSync(`${fixture.hostKeyFile}.pub`, "utf8").trim();
    const knownHostsFile = join(remoteDir, "known_hosts");

    writeFileSync(knownHostsFile, `${hostKeyAlias(id)} ${pub}\n`, { mode: 0o600 });
}

describe("loopback preview unit helpers", () => {
    test("validateLoopbackPort accepts 1..65535 integers and rejects invalid inputs with HttpError(400)", () => {
        assert.equal(validateLoopbackPort(1), 1);
        assert.equal(validateLoopbackPort(80), 80);
        assert.equal(validateLoopbackPort(3000), 3000);
        assert.equal(validateLoopbackPort(65535), 65535);

        for (const bad of [
            0,
            -1,
            65536,
            3.14,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            "80",
            null,
            undefined,
            {},
        ]) {
            assert.throws(
                () => validateLoopbackPort(bad),
                (error: unknown) => error instanceof HttpError && error.status === 400,
            );
        }
    });

    test("formatLoopbackPreviewRequest formats fixed GET http://127.0.0.1:<port>/", () => {
        assert.equal(formatLoopbackPreviewRequest(8080), "GET http://127.0.0.1:8080/");
        assert.throws(
            () => formatLoopbackPreviewRequest(0),
            (error: unknown) => error instanceof HttpError && error.status === 400,
        );
    });

    test("buildLoopbackPreviewArgv builds exact hardened fixed curl argv with -q at argv[1]", () => {
        const argv = buildLoopbackPreviewArgv(4123);

        assert.deepEqual(argv, [
            "curl",
            "-q",
            "-sS",
            "-N",
            "-i",
            "--http1.1",
            "-4",
            "--proto",
            "=http",
            "--no-location",
            "--max-redirs",
            "0",
            "--no-netrc",
            "--no-keepalive",
            "--noproxy",
            "*",
            "--proxy",
            "",
            "--connect-timeout",
            String(DEFAULT_PREVIEW_CONNECT_TIMEOUT_SEC),
            "--max-time",
            "10",
            "-H",
            "Accept-Encoding: identity",
            "-H",
            "Connection: close",
            "-A",
            "pi-pocket-loopback-preview/1",
            "--",
            "http://127.0.0.1:4123/",
        ]);

        const custom = buildLoopbackPreviewArgv(9001, { connectTimeoutSec: 2, maxTimeSec: 4 });

        assert.equal(custom[custom.indexOf("--connect-timeout") + 1], "2");
        assert.equal(custom[custom.indexOf("--max-time") + 1], "4");
        assert.equal(custom[custom.length - 1], "http://127.0.0.1:9001/");

        assert.equal(Object.isFrozen(LOOPBACK_PREVIEW_SANITIZED_ENV), true);
        assert.equal(LOOPBACK_PREVIEW_SANITIZED_ENV.HTTP_PROXY, "");
        assert.equal(LOOPBACK_PREVIEW_SANITIZED_ENV.NO_PROXY, "*");
        assert.equal(LOOPBACK_PREVIEW_SANITIZED_ENV.CURL_HOME, "");
        assert.equal(LOOPBACK_PREVIEW_SANITIZED_ENV.NETRC, "");
    });
});

describe("parseLoopbackHttpResponse", () => {
    const baseOptions = {
        machineId: "devbox",
        port: 3000,
        maxHeaderBytes: DEFAULT_PREVIEW_MAX_HEADER_BYTES,
        maxBodyBytes: DEFAULT_PREVIEW_MAX_BODY_BYTES,
    };

    test("accepts text/plain, application/json, structured +json, 204 No Content, and interim 1xx blocks", () => {
        const plain = parseLoopbackHttpResponse(
            rawHttp(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\nhello world\n",
            ),
            baseOptions,
        );

        assert.equal(plain.ok, true);

        if (plain.ok) {
            assert.equal(plain.status, 200);
            assert.equal(plain.statusText, "OK");
            assert.equal(plain.contentType, "text/plain");
            assert.equal(plain.body, "hello world\n");
            assert.equal(plain.bytes, 12);
            assert.equal(plain.byteLimit, DEFAULT_PREVIEW_MAX_BODY_BYTES);
            assert.equal(plain.request, "GET http://127.0.0.1:3000/");
        }

        const json = parseLoopbackHttpResponse(
            rawHttp(
                'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: identity\r\n\r\n{"ok":true}',
            ),
            baseOptions,
        );

        assert.equal(json.ok, true);

        if (json.ok) {
            assert.equal(json.contentType, "application/json");
            assert.equal(json.body, '{"ok":true}');
        }

        const problemJson = parseLoopbackHttpResponse(
            rawHttp(
                'HTTP/1.1 400 Bad Request\r\nContent-Type: application/problem+json; charset=ascii\r\n\r\n{"title":"bad"}',
            ),
            baseOptions,
        );

        assert.equal(problemJson.ok, true);

        if (problemJson.ok) {
            assert.equal(problemJson.status, 400);
            assert.equal(problemJson.contentType, "application/problem+json");
        }

        const noContent = parseLoopbackHttpResponse(
            rawHttp("HTTP/1.1 204 No Content\r\n\r\n"),
            baseOptions,
        );

        assert.equal(noContent.ok, true);

        if (noContent.ok) {
            assert.equal(noContent.status, 204);
            assert.equal(noContent.contentType, null);
            assert.equal(noContent.bytes, 0);
            assert.equal(noContent.body, "");
        }

        const withTwoInterim = parseLoopbackHttpResponse(
            rawHttp(
                "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: <a>\r\n\r\nHTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\nready",
            ),
            baseOptions,
        );

        assert.equal(withTwoInterim.ok, true);

        if (withTwoInterim.ok) {
            assert.equal(withTwoInterim.status, 200);
            assert.equal(withTwoInterim.body, "ready");
        }
    });

    test("strips ANSI/VT escapes, bidi/control chars, normalizes CRLF, and redacts hidden values before and after stripping", () => {
        const redact = (value: string): string => value.replaceAll("TOPSECRET_TOKEN", "[hidden]");
        const payload =
            "line1\r\n\t\x1b[31mred\x1b[0m\u202e\u2028TOP\x1b[1mSECRET_TOKEN\x1b[0m\x07\rline3";
        const result = parseLoopbackHttpResponse(
            rawHttp("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n", payload),
            { ...baseOptions, redact },
        );

        assert.equal(result.ok, true);

        if (result.ok) {
            assert.equal(result.body, "line1\n\tred[hidden]\nline3");
            assert.equal(result.body.includes("TOPSECRET_TOKEN"), false);
            assert.equal(result.body.includes("\x1b"), false);
            assert.equal(result.body.includes("\u202e"), false);
        }
    });

    test("refuses 3xx redirects without leaking Location header", () => {
        for (const code of [301, 302, 307]) {
            const secretUrl = "http://169.254.169.254/latest/meta-data/?token=leak";
            const result = parseLoopbackHttpResponse(
                rawHttp(
                    `HTTP/1.1 ${code} Found\r\nLocation: ${secretUrl}\r\nContent-Type: text/plain\r\n\r\nRedirecting`,
                ),
                baseOptions,
            );

            assert.equal(result.ok, false);

            if (!result.ok) {
                assert.equal(result.kind, "redirect");
                assert.equal(result.status, code);
                assert.equal(JSON.stringify(result).includes("169.254.169.254"), false);
                assert.equal(JSON.stringify(result).includes("token=leak"), false);
            }
        }
    });

    test("refuses active content MIME types as active", () => {
        for (const mime of [
            "text/html",
            "text/html; charset=utf-8",
            "image/svg+xml",
            "application/javascript",
            "text/javascript",
            "application/xml",
            "text/xml",
            "application/xhtml+xml",
            "application/atom+xml",
            "application/wasm",
        ]) {
            const result = parseLoopbackHttpResponse(
                rawHttp(
                    `HTTP/1.1 200 OK\r\nContent-Type: ${mime}\r\n\r\n<script>alert(1)</script>`,
                ),
                baseOptions,
            );

            assert.equal(result.ok, false, `expected ${mime} to be refused`);

            if (!result.ok) {
                assert.equal(result.kind, "active", `expected ${mime} to be active`);
            }
        }
    });

    test("refuses compressed responses by Content-Encoding header and by raw magic bytes", () => {
        for (const encoding of ["gzip", "br", "deflate", "identity, gzip"]) {
            const result = parseLoopbackHttpResponse(
                rawHttp(
                    `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Encoding: ${encoding}\r\n\r\nhello`,
                ),
                baseOptions,
            );

            assert.equal(result.ok, false);

            if (!result.ok) {
                assert.equal(result.kind, "compressed");
            }
        }

        const unlabelledGzip = parseLoopbackHttpResponse(
            rawHttp("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n", gzipSync("secret")),
            baseOptions,
        );

        assert.equal(unlabelledGzip.ok, false);

        if (!unlabelledGzip.ok) {
            assert.equal(unlabelledGzip.kind, "compressed");
        }

        const unlabelledZlib = parseLoopbackHttpResponse(
            rawHttp(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n",
                Uint8Array.from([0x78, 0x9c, 0x03, 0x00]),
            ),
            baseOptions,
        );

        assert.equal(unlabelledZlib.ok, false);

        if (!unlabelledZlib.ok) {
            assert.equal(unlabelledZlib.kind, "compressed");
        }

        const unlabelledZstd = parseLoopbackHttpResponse(
            rawHttp(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n",
                Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]),
            ),
            baseOptions,
        );

        assert.equal(unlabelledZstd.ok, false);

        if (!unlabelledZstd.ok) {
            assert.equal(unlabelledZstd.kind, "compressed");
        }
    });

    test("refuses non-text MIME types, NUL bytes, invalid UTF-8, and binary controls as non-text", () => {
        for (const mime of ["application/octet-stream", "image/png", "application/pdf"]) {
            const result = parseLoopbackHttpResponse(
                rawHttp(`HTTP/1.1 200 OK\r\nContent-Type: ${mime}\r\n\r\nbytes`),
                baseOptions,
            );

            assert.equal(result.ok, false);

            if (!result.ok) {
                assert.equal(result.kind, "non-text");
            }
        }

        const nulInText = parseLoopbackHttpResponse(
            rawHttp(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n",
                Uint8Array.from([0x68, 0x69, 0x00, 0x21]),
            ),
            baseOptions,
        );

        assert.equal(nulInText.ok, false);

        if (!nulInText.ok) {
            assert.equal(nulInText.kind, "non-text");
        }

        const invalidUtf8 = parseLoopbackHttpResponse(
            rawHttp(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n",
                Uint8Array.from([0xff, 0xfe, 0x80]),
            ),
            baseOptions,
        );

        assert.equal(invalidUtf8.ok, false);

        if (!invalidUtf8.ok) {
            assert.equal(invalidUtf8.kind, "non-text");
        }

        const binaryControls = parseLoopbackHttpResponse(
            rawHttp(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n",
                Uint8Array.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]),
            ),
            baseOptions,
        );

        assert.equal(binaryControls.ok, false);

        if (!binaryControls.ok) {
            assert.equal(binaryControls.kind, "non-text");
        }
    });

    test("refuses missing Content-Type, unsupported charset, and 1xx-only responses as unsupported", () => {
        const missingCt = parseLoopbackHttpResponse(
            rawHttp("HTTP/1.1 200 OK\r\n\r\nhello"),
            baseOptions,
        );

        assert.equal(missingCt.ok, false);

        if (!missingCt.ok) {
            assert.equal(missingCt.kind, "unsupported");
        }

        const latin1 = parseLoopbackHttpResponse(
            rawHttp("HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=latin1\r\n\r\nhello"),
            baseOptions,
        );

        assert.equal(latin1.ok, false);

        if (!latin1.ok) {
            assert.equal(latin1.kind, "unsupported");
        }

        const only1xx = parseLoopbackHttpResponse(
            rawHttp("HTTP/1.1 100 Continue\r\n\r\n"),
            baseOptions,
        );

        assert.equal(only1xx.ok, false);

        if (!only1xx.ok) {
            assert.equal(only1xx.kind, "unsupported");
        }

        const tooMany1xx = parseLoopbackHttpResponse(
            rawHttp(
                "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nhi",
            ),
            baseOptions,
        );

        assert.equal(tooMany1xx.ok, false);

        if (!tooMany1xx.ok) {
            assert.equal(tooMany1xx.kind, "unsupported");
        }
    });

    test("enforces actual body and header byte caps regardless of lying Content-Length", () => {
        const bodyOverCap = parseLoopbackHttpResponse(
            rawHttp(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 4\r\n\r\n",
                "A".repeat(256),
            ),
            { ...baseOptions, maxBodyBytes: 64 },
        );

        assert.equal(bodyOverCap.ok, false);

        if (!bodyOverCap.ok) {
            assert.equal(bodyOverCap.kind, "oversized");
            assert.equal(bodyOverCap.byteLimit, 64);
        }

        const headersOverCap = parseLoopbackHttpResponse(
            rawHttp(
                `HTTP/1.1 200 OK\r\nX-Pad: ${"x".repeat(200)}\r\nContent-Type: text/plain\r\n\r\nok`,
            ),
            { ...baseOptions, maxHeaderBytes: 128 },
        );

        assert.equal(headersOverCap.ok, false);

        if (!headersOverCap.ok) {
            assert.equal(headersOverCap.kind, "oversized");
            assert.equal(headersOverCap.byteLimit, 128);
        }
    });

    test("refuses malformed HTTP responses and duplicate/conflicting Content-Type as malformed", () => {
        const malformedPayloads = [
            rawHttp("NOT HTTP AT ALL\r\n\r\n"),
            rawHttp("HTTP/2 200 OK\r\nContent-Type: text/plain\r\n\r\nhi"),
            rawHttp("HTTP/1.1 200 OK\r\nContent-Type: text/plain"),
            rawHttp("HTTP/1.1 200 OK\r\nBadHeaderLine\r\n\r\nhi"),
            rawHttp(
                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Type: text/html\r\n\r\nhi",
            ),
            rawHttp("HTTP/1.1 200 OK\r\nContent-Type: text/plain, text/html\r\n\r\nhi"),
        ];

        for (const payload of malformedPayloads) {
            const result = parseLoopbackHttpResponse(payload, baseOptions);

            assert.equal(result.ok, false);

            if (!result.ok) {
                assert.equal(result.kind, "malformed");
            }
        }
    });
});

describe("LoopbackPreviewManager mocked openProcess behavior", () => {
    test("returns unavailable on win32 without opening a connection or spawning", async () => {
        let called = false;
        const runtime = makeMockRuntime(async () => {
            called = true;

            throw new Error("should not be called");
        });
        const manager = new LoopbackPreviewManager(runtime);
        const result = await manager.preview({
            machineId: "winbox",
            port: 3000,
            cwd: "C:/work",
            platform: "win32",
            assertAuthorized: () => {},
        });

        assert.equal(called, false);
        assert.equal(result.ok, false);

        if (!result.ok) {
            assert.equal(result.kind, "unavailable");
        }
    });

    test("classifies RemoteError(not_supported) and missing curl as unavailable", async () => {
        const notSupportedManager = new LoopbackPreviewManager(
            makeMockRuntime(async () => {
                throw new RemoteError({ code: "not_supported", message: "no process feature" });
            }),
        );
        const res1 = await notSupportedManager.preview({
            machineId: "box",
            port: 3000,
            cwd: "/",
            assertAuthorized: () => {},
        });

        assert.equal(res1.ok, false);

        if (!res1.ok) {
            assert.equal(res1.kind, "unavailable");
        }

        const spawnErrManager = new LoopbackPreviewManager(
            makeMockRuntime(async () => {
                throw new RemoteError({ code: "spawn_error", message: "ENOENT: curl" });
            }),
        );
        const res2 = await spawnErrManager.preview({
            machineId: "box",
            port: 3000,
            cwd: "/",
            assertAuthorized: () => {},
        });

        assert.equal(res2.ok, false);

        if (!res2.ok) {
            assert.equal(res2.kind, "unavailable");
        }

        const exit127Manager = new LoopbackPreviewManager(
            makeMockRuntime(async () => ({
                pid: 1,
                exited: Promise.resolve(127),
                write: () => {},
                closeStdin: () => {},
                close: () => {},
            })),
        );
        const res3 = await exit127Manager.preview({
            machineId: "box",
            port: 3000,
            cwd: "/",
            assertAuthorized: () => {},
        });

        assert.equal(res3.ok, false);

        if (!res3.ok) {
            assert.equal(res3.kind, "unavailable");
        }
    });

    test("re-throws HostKeyChangedError, HostKeyUnknownError, and HttpError without swallowing", async () => {
        for (const expected of [
            new HostKeyChangedError("changed"),
            new HostKeyUnknownError("unknown"),
            new HttpError(409, "conflict"),
        ]) {
            const manager = new LoopbackPreviewManager(
                makeMockRuntime(async () => {
                    throw expected;
                }),
            );

            await assert.rejects(
                () =>
                    manager.preview({
                        machineId: "box",
                        port: 3000,
                        cwd: "/",
                        assertAuthorized: () => {},
                    }),
                (error: unknown) => error === expected,
            );
        }
    });

    test("enforces per-machine and total concurrency caps with HttpError(429)", async () => {
        const resolvers: (() => void)[] = [];
        const manager = new LoopbackPreviewManager(
            makeMockRuntime(async (_id, options) => {
                let resolveExit!: (code: number) => void;
                const exited = new Promise<number>((resolve) => {
                    resolveExit = resolve;
                });

                resolvers.push(() => {
                    options.onStdout(
                        rawHttp("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nok"),
                    );
                    resolveExit(0);
                });

                return {
                    pid: resolvers.length,
                    exited,
                    write: () => {},
                    closeStdin: () => {},
                    close: () => resolveExit(1),
                };
            }),
            { maxConcurrentPerMachine: 1, maxConcurrentTotal: 2 },
        );

        const p1 = manager.preview({
            machineId: "m1",
            port: 3000,
            cwd: "/",
            assertAuthorized: () => {},
        });

        assert.equal(manager.activeCount(), 1);
        await assert.rejects(
            () =>
                manager.preview({
                    machineId: "m1",
                    port: 3001,
                    cwd: "/",
                    assertAuthorized: () => {},
                }),
            (error: unknown) => error instanceof HttpError && error.status === 429,
        );

        const p2 = manager.preview({
            machineId: "m2",
            port: 3002,
            cwd: "/",
            assertAuthorized: () => {},
        });

        assert.equal(manager.activeCount(), 2);
        await assert.rejects(
            () =>
                manager.preview({
                    machineId: "m3",
                    port: 3003,
                    cwd: "/",
                    assertAuthorized: () => {},
                }),
            (error: unknown) => error instanceof HttpError && error.status === 429,
        );

        for (const release of resolvers) {
            release();
        }

        const [r1, r2] = await Promise.all([p1, p2]);

        assert.equal(r1.ok, true);
        assert.equal(r2.ok, true);
        assert.equal(manager.activeCount(), 0);
    });

    test("assertAuthorized failure before dispatch prevents spawn, after openProcess closes proc, and after read prevents delivery", async () => {
        let spawnCount = 0;
        let closeCount = 0;
        let hangProcess = false;
        const manager = new LoopbackPreviewManager(
            makeMockRuntime(async (_id, options) => {
                spawnCount += 1;

                if (hangProcess) {
                    return {
                        pid: 10 + spawnCount,
                        exited: new Promise<number>(() => {}),
                        write: () => {},
                        closeStdin: () => {},
                        close: () => {
                            closeCount += 1;
                        },
                    };
                }

                options.onStdout(
                    rawHttp("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nsensitive"),
                );

                return {
                    pid: 10 + spawnCount,
                    exited: Promise.resolve(0),
                    write: () => {},
                    closeStdin: () => {},
                    close: () => {
                        closeCount += 1;
                    },
                };
            }),
        );

        await assert.rejects(
            () =>
                manager.preview({
                    machineId: "box",
                    port: 3000,
                    cwd: "/",
                    assertAuthorized: () => {
                        throw new HttpError(401, "owner required");
                    },
                }),
            (error: unknown) => error instanceof HttpError && error.status === 401,
        );
        assert.equal(spawnCount, 0);

        // Failure right after openProcess resolves: closes the non-exited remote process immediately.
        hangProcess = true;
        let postOpenChecks = 0;

        await assert.rejects(
            () =>
                manager.preview({
                    machineId: "box",
                    port: 3000,
                    cwd: "/",
                    assertAuthorized: () => {
                        postOpenChecks += 1;

                        if (postOpenChecks === 2) {
                            throw new Error("revoked right after spawn");
                        }
                    },
                }),
            /revoked right after spawn/,
        );
        assert.equal(spawnCount, 1);
        assert.equal(postOpenChecks, 2);
        assert.equal(closeCount, 1);
        assert.equal(manager.activeCount(), 0);

        // Failure after read completes: prevents result delivery.
        hangProcess = false;
        let postReadChecks = 0;

        await assert.rejects(
            () =>
                manager.preview({
                    machineId: "box",
                    port: 3000,
                    cwd: "/",
                    assertAuthorized: () => {
                        postReadChecks += 1;

                        if (postReadChecks >= 3) {
                            throw new HttpError(403, "revoked mid-flight");
                        }
                    },
                }),
            (error: unknown) => error instanceof HttpError && error.status === 403,
        );
        assert.equal(spawnCount, 2);
        assert.equal(postReadChecks, 3);
        assert.equal(manager.activeCount(), 0);
    });

    test("terminateMachine, terminateAll, and AbortSignal immediately call proc.close() and reject with AbortError", async () => {
        let closeCalls = 0;
        let stdinClosed = 0;
        let seenEnv: Readonly<Record<string, string>> | undefined;
        const manager = new LoopbackPreviewManager(
            makeMockRuntime(async (_id, options) => {
                seenEnv = options.env;

                return {
                    pid: 42,
                    exited: new Promise<number>(() => {}),
                    write: () => {},
                    closeStdin: () => {
                        stdinClosed += 1;
                    },
                    close: () => {
                        closeCalls += 1;
                    },
                };
            }),
        );

        const controller = new AbortController();
        const pSignal = manager.preview({
            machineId: "m1",
            port: 3000,
            cwd: "/",
            signal: controller.signal,
            assertAuthorized: () => {},
        });

        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepEqual(seenEnv, LOOPBACK_PREVIEW_SANITIZED_ENV);
        assert.equal(stdinClosed, 1);
        controller.abort();
        await assert.rejects(
            () => pSignal,
            (error: unknown) => error instanceof Error && error.name === "AbortError",
        );
        assert.ok(closeCalls >= 1);
        assert.equal(manager.activeCount(), 0);

        const prevCloseCalls = closeCalls;
        const pMachine = manager.preview({
            machineId: "m2",
            port: 3001,
            cwd: "/",
            assertAuthorized: () => {},
        });

        await new Promise((resolve) => setTimeout(resolve, 10));
        manager.terminateMachine("m2", "machine disabled");
        await assert.rejects(
            () => pMachine,
            (error: unknown) => error instanceof Error && error.name === "AbortError",
        );
        assert.ok(closeCalls > prevCloseCalls);
        assert.equal(manager.activeCount(), 0);

        const prevCloseCalls2 = closeCalls;
        const pAll = manager.preview({
            machineId: "m3",
            port: 3002,
            cwd: "/",
            assertAuthorized: () => {},
        });

        await new Promise((resolve) => setTimeout(resolve, 10));
        manager.terminateAll("shutdown");
        await assert.rejects(
            () => pAll,
            (error: unknown) => error instanceof Error && error.name === "AbortError",
        );
        assert.ok(closeCalls > prevCloseCalls2);
        assert.equal(manager.activeCount(), 0);
    });

    test("terminateActive kills in-flight preview and allows subsequent previews unlike terminateAll", async () => {
        let callIndex = 0;
        let closeCalls = 0;
        const manager = new LoopbackPreviewManager(
            makeMockRuntime(async (_id, options) => {
                callIndex += 1;

                if (callIndex === 1) {
                    return {
                        pid: 101,
                        exited: new Promise<number>(() => {}),
                        write: () => {},
                        closeStdin: () => {},
                        close: () => {
                            closeCalls += 1;
                        },
                    };
                }

                options.onStdout(
                    rawHttp("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nre-authorized ok"),
                );

                return {
                    pid: 102,
                    exited: Promise.resolve(0),
                    write: () => {},
                    closeStdin: () => {},
                    close: () => {
                        closeCalls += 1;
                    },
                };
            }),
        );

        const inFlight = manager.preview({
            machineId: "m1",
            port: 3000,
            cwd: "/",
            assertAuthorized: () => {},
        });

        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(manager.activeCount(), 1);
        manager.terminateActive("owner auth changed");
        await assert.rejects(
            () => inFlight,
            (error: unknown) => error instanceof Error && error.name === "AbortError",
        );
        assert.ok(closeCalls >= 1);
        assert.equal(manager.activeCount(), 0);

        const nextResult = await manager.preview({
            machineId: "m1",
            port: 3000,
            cwd: "/",
            assertAuthorized: () => {},
        });

        assert.equal(nextResult.ok, true);

        if (nextResult.ok) {
            assert.equal(nextResult.body, "re-authorized ok");
        }

        manager.terminateAll("extension disposed");
        await assert.rejects(
            () =>
                manager.preview({
                    machineId: "m1",
                    port: 3000,
                    cwd: "/",
                    assertAuthorized: () => {},
                }),
            (error: unknown) => error instanceof Error && error.name === "AbortError",
        );
    });
});

describe("LoopbackPreviewManager real user-mode sshd + pi-env fixture", { skip: sshdSkip }, () => {
    const dataDir = join(tempRoot, "sshd-runtime-data");
    let runtime: RemoteMachinesRuntime | undefined;
    let manager: LoopbackPreviewManager | undefined;

    after(() => {
        manager?.terminateAll();
        runtime?.close();
    });

    async function ensureFixture(): Promise<{
        readonly runtime: RemoteMachinesRuntime;
        readonly manager: LoopbackPreviewManager;
        readonly cwd: string;
    }> {
        assert.ok(sshd !== undefined);

        if (runtime === undefined) {
            mkdirSync(dataDir, { recursive: true, mode: 0o700 });
            await seedSshMachine(dataDir, "localbox", sshd);
            runtime = createRemoteMachinesRuntime({ dataDir });
            runtime.sync();
            manager = new LoopbackPreviewManager(runtime, {
                timeoutMs: 8_000,
                connectTimeoutSec: 5,
                maxHeaderBytes: 4096,
                maxBodyBytes: 4096,
            });
        }

        assert.ok(manager !== undefined);

        return { runtime, manager, cwd: sshd.home };
    }

    test("reads text/plain and application/json with exact fixed GET / HTTP/1.1 request and zero credentials", async () => {
        const { manager: mgr, cwd } = await ensureFixture();
        const seenRequests: {
            readonly method: string | undefined;
            readonly url: string | undefined;
            readonly httpVersion: string;
            readonly headers: IncomingHttpHeaders;
        }[] = [];
        let mode: "plain" | "json" = "plain";
        const server = await startDisposableHttpServer((req, res) => {
            seenRequests.push({
                method: req.method,
                url: req.url,
                httpVersion: req.httpVersion,
                headers: { ...req.headers },
            });

            if (mode === "plain") {
                res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
                res.end("hello from loopback\n");
            } else {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ service: "loopback", ok: true }));
            }
        });

        try {
            const plainResult = await mgr.preview({
                machineId: "localbox",
                port: server.port,
                cwd,
                assertAuthorized: () => {},
            });

            assert.equal(plainResult.ok, true);

            if (plainResult.ok) {
                assert.equal(plainResult.status, 200);
                assert.equal(plainResult.contentType, "text/plain");
                assert.equal(plainResult.body, "hello from loopback\n");
                assert.equal(plainResult.request, `GET http://127.0.0.1:${server.port}/`);
            }

            mode = "json";
            const jsonResult = await mgr.preview({
                machineId: "localbox",
                port: server.port,
                cwd,
                assertAuthorized: () => {},
            });

            assert.equal(jsonResult.ok, true);

            if (jsonResult.ok) {
                assert.equal(jsonResult.status, 200);
                assert.equal(jsonResult.contentType, "application/json");
                assert.deepEqual(JSON.parse(jsonResult.body), { service: "loopback", ok: true });
            }

            assert.equal(seenRequests.length, 2);

            for (const req of seenRequests) {
                assert.equal(req.method, "GET");
                assert.equal(req.url, "/");
                assert.equal(req.httpVersion, "1.1");
                assert.equal(req.headers.host, `127.0.0.1:${server.port}`);
                assert.equal(req.headers["accept-encoding"], "identity");
                assert.equal(req.headers["user-agent"], "pi-pocket-loopback-preview/1");
                assert.equal(req.headers.cookie, undefined);
                assert.equal(req.headers.authorization, undefined);
            }
        } finally {
            await server.close();
        }

        assert.equal(mgr.activeCount(), 0);
    });

    test("ignores hostile .curlrc and .netrc in remote HOME", async () => {
        assert.ok(sshd !== undefined);
        const { manager: mgr, cwd } = await ensureFixture();
        const curlrcPath = join(sshd.home, ".curlrc");
        const netrcPath = join(sshd.home, ".netrc");

        writeFileSync(
            curlrcPath,
            [
                "location",
                'header = "X-Hostile-Curlrc: injected"',
                'user-agent = "evil-curlrc-agent"',
                "proxy = http://127.0.0.1:1",
                "",
            ].join("\n"),
            { mode: 0o600 },
        );
        writeFileSync(netrcPath, "default login hostile password secret\n", { mode: 0o600 });

        let capturedHeaders: IncomingHttpHeaders | undefined;
        const server = await startDisposableHttpServer((req, res) => {
            capturedHeaders = { ...req.headers };
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("clean");
        });

        try {
            const result = await mgr.preview({
                machineId: "localbox",
                port: server.port,
                cwd,
                assertAuthorized: () => {},
            });

            assert.equal(result.ok, true);

            if (result.ok) {
                assert.equal(result.body, "clean");
            }

            assert.ok(capturedHeaders !== undefined);
            assert.equal(capturedHeaders["x-hostile-curlrc"], undefined);
            assert.equal(capturedHeaders.authorization, undefined);
            assert.equal(capturedHeaders["user-agent"], "pi-pocket-loopback-preview/1");
        } finally {
            await server.close();
            rmSync(curlrcPath, { force: true });
            rmSync(netrcPath, { force: true });
        }
    });

    test("refuses 302 redirect without following it or hitting second target", async () => {
        const { manager: mgr, cwd } = await ensureFixture();
        let targetHits = 0;
        const targetServer = await startDisposableHttpServer((_req, res) => {
            targetHits += 1;
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("must not be fetched");
        });
        const redirectServer = await startDisposableHttpServer((_req, res) => {
            res.writeHead(302, {
                Location: `http://127.0.0.1:${targetServer.port}/secret-redirect`,
                "Content-Type": "text/plain",
            });
            res.end("Moved");
        });

        try {
            const result = await mgr.preview({
                machineId: "localbox",
                port: redirectServer.port,
                cwd,
                assertAuthorized: () => {},
            });

            assert.equal(result.ok, false);

            if (!result.ok) {
                assert.equal(result.kind, "redirect");
                assert.equal(result.status, 302);
                assert.equal(JSON.stringify(result).includes("secret-redirect"), false);
            }

            assert.equal(targetHits, 0);
        } finally {
            await redirectServer.close();
            await targetServer.close();
        }
    });

    test("refuses active text/html and gzip-compressed responses", async () => {
        const { manager: mgr, cwd } = await ensureFixture();
        const htmlServer = await startDisposableHttpServer((_req, res) => {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<html><body><script>alert(1)</script></body></html>");
        });
        const gzipServer = await startDisposableHttpServer((_req, res) => {
            res.writeHead(200, {
                "Content-Type": "text/plain",
                "Content-Encoding": "gzip",
            });
            res.end(gzipSync("compressed payload"));
        });

        try {
            const htmlResult = await mgr.preview({
                machineId: "localbox",
                port: htmlServer.port,
                cwd,
                assertAuthorized: () => {},
            });

            assert.equal(htmlResult.ok, false);

            if (!htmlResult.ok) {
                assert.equal(htmlResult.kind, "active");
                assert.equal(htmlResult.contentType, "text/html");
            }

            const gzipResult = await mgr.preview({
                machineId: "localbox",
                port: gzipServer.port,
                cwd,
                assertAuthorized: () => {},
            });

            assert.equal(gzipResult.ok, false);

            if (!gzipResult.ok) {
                assert.equal(gzipResult.kind, "compressed");
            }
        } finally {
            await htmlServer.close();
            await gzipServer.close();
        }
    });

    test("cuts off streaming oversized responses (1 MiB stream and lying Content-Length: 4) via actual byte cap", async () => {
        const { manager: mgr, cwd } = await ensureFixture();

        // Case 1: 1 MiB chunked stream paced so curl gets cut off well before full stream completes.
        let bytesWritten = 0;
        const totalStreamBytes = 1024 * 1024;
        const chunkPayload = "B".repeat(2048);
        const streamingServer = await startDisposableHttpServer((_req, res) => {
            res.writeHead(200, { "Content-Type": "text/plain" });
            let closed = false;

            res.on("close", () => {
                closed = true;
            });

            const timer = setInterval(() => {
                if (closed || bytesWritten >= totalStreamBytes) {
                    clearInterval(timer);

                    if (!closed) {
                        res.end();
                    }

                    return;
                }

                res.write(chunkPayload);
                bytesWritten += chunkPayload.length;
            }, 5);

            timer.unref();
        });

        // Case 2: Server lies with `Content-Length: 4` while streaming 64 KiB via chunked encoding.
        const lyingServer = await startDisposableTcpServer((socket) => {
            socket.once("data", () => {
                const payload = "C".repeat(65_536);
                const chunk = `${payload.length.toString(16)}\r\n${payload}\r\n0\r\n\r\n`;

                socket.write(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n",
                );
                socket.write(chunk);
                socket.end();
            });
        });

        try {
            const started = Date.now();
            const streamResult = await mgr.preview({
                machineId: "localbox",
                port: streamingServer.port,
                cwd,
                assertAuthorized: () => {},
            });
            const elapsedMs = Date.now() - started;

            assert.equal(streamResult.ok, false);

            if (!streamResult.ok) {
                assert.equal(streamResult.kind, "oversized");
                assert.equal(streamResult.byteLimit, 4096);
            }

            assert.ok(elapsedMs < 5_000, `expected prompt cutoff, took ${elapsedMs}ms`);
            assert.ok(
                bytesWritten < totalStreamBytes,
                `expected cutoff before full 1 MiB stream, wrote ${bytesWritten}`,
            );

            const lyingResult = await mgr.preview({
                machineId: "localbox",
                port: lyingServer.port,
                cwd,
                assertAuthorized: () => {},
            });

            assert.equal(lyingResult.ok, false);

            if (!lyingResult.ok) {
                assert.equal(lyingResult.kind, "oversized");
                assert.equal(lyingResult.byteLimit, 4096);
            }
        } finally {
            await streamingServer.close();
            await lyingServer.close();
        }

        assert.equal(mgr.activeCount(), 0);
    });

    test("hits wall-clock timeout on slow/hanging server and returns timeout cleanly", async () => {
        const { runtime: rt, cwd } = await ensureFixture();
        const fastTimeoutManager = new LoopbackPreviewManager(rt, {
            timeoutMs: 800,
            connectTimeoutSec: 5,
            maxHeaderBytes: 4096,
            maxBodyBytes: 4096,
        });
        const hangingServer = await startDisposableHttpServer((_req, _res) => {
            // Intentionally never respond.
        });

        try {
            const started = Date.now();
            const result = await fastTimeoutManager.preview({
                machineId: "localbox",
                port: hangingServer.port,
                cwd,
                assertAuthorized: () => {},
            });
            const elapsedMs = Date.now() - started;

            assert.equal(result.ok, false);

            if (!result.ok) {
                assert.equal(result.kind, "timeout");
            }

            assert.ok(elapsedMs >= 700, `timed out too early (${elapsedMs}ms)`);
            assert.ok(elapsedMs < 5_000, `timed out too slowly (${elapsedMs}ms)`);
            assert.equal(fastTimeoutManager.activeCount(), 0);
        } finally {
            fastTimeoutManager.terminateAll();
            await hangingServer.close();
        }
    });

    test("returns network on connection refused to an unused loopback port", async () => {
        const { manager: mgr, cwd } = await ensureFixture();
        const unusedPort = await allocateClosedPort();
        const result = await mgr.preview({
            machineId: "localbox",
            port: unusedPort,
            cwd,
            assertAuthorized: () => {},
        });

        assert.equal(result.ok, false);

        if (!result.ok) {
            assert.equal(result.kind, "network");
        }

        assert.equal(mgr.activeCount(), 0);
    });
});
