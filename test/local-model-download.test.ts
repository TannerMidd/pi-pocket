import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
    DOWNLOAD_MAX_ATTEMPTS,
    DOWNLOAD_RETRY_BACKOFF_MS,
    DOWNLOAD_STALL_MS,
    downloadModelBundle,
    downloadVerifiedFile,
    type ModelManifest,
} from "../src/server/extensions/local-models/local-model.ts";

/** Generous stall window for tests that never expect the watchdog to fire. */
const NO_STALL_MS = 5_000;
/** Comfortable per-phase stall window for tests that exercise the real stall watchdog on busy CI runners. */
const WATCHDOG_STALL_MS = 300;

const sha256 = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });

    return { promise, resolve };
}

async function withServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
    run: (base: string) => Promise<void>,
): Promise<void> {
    const server = createServer(handler);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
        const { port } = server.address() as { port: number };

        await run(`http://127.0.0.1:${port}`);
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
}

function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-local-model-"));

    return run(dir).finally(() => {
        rmSync(dir, { recursive: true, force: true });
    });
}

function makeManifest(files: Record<string, Buffer>): ModelManifest {
    return {
        schemaVersion: 1,
        version: "1.0.0",
        files: Object.fromEntries(
            Object.entries(files).map(([name, data]) => [
                name,
                { bytes: data.length, sha256: sha256(data) },
            ]),
        ),
    };
}

function parseRangeStart(header: string | undefined): number | undefined {
    if (header === undefined) {
        return undefined;
    }

    const match = /^bytes=(\d+)-$/i.exec(header.trim());

    return match === null ? undefined : Number(match[1]);
}

test("default watchdog and retry constants have expected values", () => {
    assert.equal(DOWNLOAD_STALL_MS, 15_000);
    assert.equal(DOWNLOAD_MAX_ATTEMPTS, 5);
    assert.equal(DOWNLOAD_RETRY_BACKOFF_MS, 500);
});

test("stall watchdog aborts a hung stream and resumes via Range on a fresh connection across redirects", async () => {
    const payload = randomBytes(32 * 1024);
    const firstSplit = 4 * 1024;
    const ranges: (string | undefined)[] = [];
    const clientPorts = new Set<number>();
    let cdnHits = 0;

    await withServer(
        (req, res) => {
            if (req.url === "/release/encoder.onnx") {
                res.writeHead(302, { location: "/cdn/encoder.onnx" });
                res.end();

                return;
            }

            if (req.url !== "/cdn/encoder.onnx") {
                res.writeHead(404).end();

                return;
            }

            cdnHits += 1;
            ranges.push(req.headers.range);

            if (req.socket.remotePort !== undefined) {
                clientPorts.add(req.socket.remotePort);
            }

            if (cdnHits === 1) {
                // Flush the first small chunk and stall without closing so the real stall watchdog fires.
                res.writeHead(200, { "content-length": String(payload.length) });
                res.write(payload.subarray(0, firstSplit));

                return;
            }

            const start = parseRangeStart(req.headers.range);

            assert.equal(start, firstSplit, `expected Range from ${firstSplit} on retry`);
            const tail = payload.subarray(start);

            res.writeHead(206, {
                "content-length": String(tail.length),
                "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
            });
            res.end(tail);
        },
        async (base) => {
            await withTempDir(async (dir) => {
                const target = join(dir, "model");
                const manifest = makeManifest({ "encoder.onnx": payload });
                const progress: string[] = [];

                await downloadModelBundle({
                    base: `${base}/release`,
                    files: ["encoder.onnx"],
                    manifest,
                    target,
                    signal: AbortSignal.timeout(10_000),
                    onProgress: (step) => progress.push(step),
                    stallTimeoutMs: WATCHDOG_STALL_MS,
                    retryBackoffMs: 5,
                });

                assert.equal(cdnHits, 2);
                assert.deepEqual(ranges, [undefined, `bytes=${firstSplit}-`]);
                assert.ok(
                    clientPorts.size >= 2,
                    `expected fresh TCP connection on retry, saw ${clientPorts.size} ports`,
                );
                assert.deepEqual(readFileSync(join(target, "encoder.onnx")), payload);
                assert.ok(existsSync(join(target, "manifest.json")));
                assert.ok(progress.length > 0);
                assert.deepEqual(readdirSync(dir), ["model"]);
            });
        },
    );
});

test("resumes deterministically across repeated mid-stream socket drops via Range on fresh connections", async () => {
    const payload = randomBytes(96 * 1024);
    const firstSplit = 32 * 1024;
    const secondSplit = 64 * 1024;
    const ranges: (string | undefined)[] = [];
    const clientPorts = new Set<number>();
    const firstSaved = deferred();
    const secondSaved = deferred();
    let cdnHits = 0;

    await withServer(
        (req, res) => {
            if (req.url === "/release/encoder.onnx") {
                res.writeHead(302, { location: "/cdn/encoder.onnx" });
                res.end();

                return;
            }

            if (req.url !== "/cdn/encoder.onnx") {
                res.writeHead(404).end();

                return;
            }

            cdnHits += 1;
            ranges.push(req.headers.range);

            if (req.socket.remotePort !== undefined) {
                clientPorts.add(req.socket.remotePort);
            }

            if (cdnHits === 1) {
                res.writeHead(200, { "content-length": String(payload.length) });
                res.write(payload.subarray(0, firstSplit));
                // Drop the socket only after the client confirms the first chunk is written to disk.
                void firstSaved.promise.then(() => {
                    req.socket.destroy();
                });

                return;
            }

            const start = parseRangeStart(req.headers.range);

            assert.ok(start !== undefined, `expected Range header on attempt ${cdnHits}`);

            if (cdnHits === 2) {
                const remaining = payload.length - start;

                res.writeHead(206, {
                    "content-length": String(remaining),
                    "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
                });
                res.write(payload.subarray(start, secondSplit));
                void secondSaved.promise.then(() => {
                    req.socket.destroy();
                });

                return;
            }

            const tail = payload.subarray(start);

            res.writeHead(206, {
                "content-length": String(tail.length),
                "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
            });
            res.end(tail);
        },
        async (base) => {
            await withTempDir(async (dir) => {
                let received = 0;

                await downloadVerifiedFile(
                    `${base}/release`,
                    "encoder.onnx",
                    { bytes: payload.length, sha256: sha256(payload) },
                    dir,
                    AbortSignal.timeout(10_000),
                    (delta) => {
                        received += delta;

                        if (received >= firstSplit) {
                            firstSaved.resolve();
                        }

                        if (received >= secondSplit) {
                            secondSaved.resolve();
                        }
                    },
                    { stallTimeoutMs: NO_STALL_MS, retryBackoffMs: 0 },
                );

                assert.equal(cdnHits, 3);
                assert.deepEqual(ranges, [
                    undefined,
                    `bytes=${firstSplit}-`,
                    `bytes=${secondSplit}-`,
                ]);
                assert.ok(
                    clientPorts.size >= 3,
                    `expected fresh TCP connection per retry, saw ${clientPorts.size} ports`,
                );
                assert.equal(received, payload.length);
                assert.deepEqual(readFileSync(join(dir, "encoder.onnx")), payload);
            });
        },
    );
});

test("restarts cleanly from byte 0 when the server ignores Range and answers 200", async () => {
    const payload = randomBytes(40 * 1024);
    const splitAt = 12 * 1024;
    const ranges: (string | undefined)[] = [];
    const partialSaved = deferred();
    let attempts = 0;

    await withServer(
        (req, res) => {
            if (req.url !== "/model.onnx") {
                res.writeHead(404).end();

                return;
            }

            attempts += 1;
            ranges.push(req.headers.range);

            if (attempts === 1) {
                res.writeHead(200, { "content-length": String(payload.length) });
                res.write(payload.subarray(0, splitAt));
                void partialSaved.promise.then(() => {
                    req.socket.destroy();
                });

                return;
            }

            // Ignore Range and return the entire file with HTTP 200.
            res.writeHead(200, { "content-length": String(payload.length) });
            res.end(payload);
        },
        async (base) => {
            await withTempDir(async (dir) => {
                let netReportedBytes = 0;

                await downloadVerifiedFile(
                    base,
                    "model.onnx",
                    { bytes: payload.length, sha256: sha256(payload) },
                    dir,
                    AbortSignal.timeout(10_000),
                    (delta) => {
                        netReportedBytes += delta;

                        if (attempts === 1 && netReportedBytes >= splitAt) {
                            partialSaved.resolve();
                        }
                    },
                    { stallTimeoutMs: NO_STALL_MS, retryBackoffMs: 0 },
                );

                assert.equal(attempts, 2);
                assert.deepEqual(ranges, [undefined, `bytes=${splitAt}-`]);
                assert.equal(netReportedBytes, payload.length);
                assert.deepEqual(readFileSync(join(dir, "model.onnx")), payload);
            });
        },
    );
});

test("treats HTTP 416 as complete when all expected bytes are already on disk", async () => {
    const payload = randomBytes(16 * 1024);
    const ranges: (string | undefined)[] = [];
    const allBytesSaved = deferred();
    let attempts = 0;

    await withServer(
        (req, res) => {
            if (req.url !== "/vocab.txt") {
                res.writeHead(404).end();

                return;
            }

            attempts += 1;
            ranges.push(req.headers.range);

            if (attempts === 1) {
                // Deliver every byte, then cut the chunked stream before the terminating chunk once saved.
                res.writeHead(200, { "transfer-encoding": "chunked" });
                res.write(payload);
                void allBytesSaved.promise.then(() => {
                    req.socket.destroy();
                });

                return;
            }

            res.writeHead(416, { "content-range": `bytes */${payload.length}` });
            res.end();
        },
        async (base) => {
            await withTempDir(async (dir) => {
                let received = 0;

                await downloadVerifiedFile(
                    base,
                    "vocab.txt",
                    { bytes: payload.length, sha256: sha256(payload) },
                    dir,
                    AbortSignal.timeout(10_000),
                    (delta) => {
                        received += delta;

                        if (received >= payload.length) {
                            allBytesSaved.resolve();
                        }
                    },
                    { stallTimeoutMs: NO_STALL_MS, retryBackoffMs: 0 },
                );

                assert.equal(attempts, 2);
                assert.deepEqual(ranges, [undefined, `bytes=${payload.length}-`]);
                assert.deepEqual(readFileSync(join(dir, "vocab.txt")), payload);
            });
        },
    );
});

test("fails clearly and removes staging folders when every attempt stalls", async () => {
    const payload = randomBytes(8 * 1024);
    let attempts = 0;

    await withServer(
        (req, res) => {
            if (req.url !== "/encoder.onnx") {
                res.writeHead(404).end();

                return;
            }

            attempts += 1;
            const start = parseRangeStart(req.headers.range);

            if (start === undefined) {
                res.writeHead(200, { "content-length": String(payload.length) });
                res.write(payload.subarray(0, 16));

                return;
            }

            res.writeHead(206, {
                "content-length": String(payload.length - start),
                "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
            });
        },
        async (base) => {
            await withTempDir(async (dir) => {
                const target = join(dir, "model");
                const manifest = makeManifest({ "encoder.onnx": payload });

                await assert.rejects(
                    downloadModelBundle({
                        base,
                        files: ["encoder.onnx"],
                        manifest,
                        target,
                        signal: AbortSignal.timeout(10_000),
                        onProgress: () => {},
                        stallTimeoutMs: WATCHDOG_STALL_MS,
                        maxAttempts: 2,
                        retryBackoffMs: 5,
                    }),
                    /encoder\.onnx: download stalled/,
                );

                assert.equal(attempts, 2);
                assert.equal(existsSync(target), false);
                assert.deepEqual(readdirSync(dir), []);
            });
        },
    );
});

test("fails immediately without retrying on wrong checksum, oversized stream, or 404", async () => {
    const expected = randomBytes(4 * 1024);
    const corrupted = Buffer.from(expected);

    corrupted[0] = (corrupted[0] ?? 0) ^ 0xff;

    let badHashHits = 0;
    let oversizedHits = 0;
    let missingHits = 0;

    await withServer(
        (req, res) => {
            if (req.url === "/bad-hash.bin") {
                badHashHits += 1;
                res.writeHead(200, { "content-length": String(corrupted.length) });
                res.end(corrupted);

                return;
            }

            if (req.url === "/oversized.bin") {
                oversizedHits += 1;
                // Stream past expected.bytes without Content-Length to exercise the per-chunk cap.
                res.writeHead(200, { "transfer-encoding": "chunked" });
                res.write(expected);
                res.end(Buffer.from("extra"));

                return;
            }

            if (req.url === "/missing.bin") {
                missingHits += 1;
                res.writeHead(404).end();

                return;
            }

            res.writeHead(404).end();
        },
        async (base) => {
            await withTempDir(async (dir) => {
                const badManifest = makeManifest({ "bad-hash.bin": expected });

                await assert.rejects(
                    downloadModelBundle({
                        base,
                        files: ["bad-hash.bin"],
                        manifest: badManifest,
                        target: join(dir, "bad"),
                        signal: AbortSignal.timeout(10_000),
                        onProgress: () => {},
                        stallTimeoutMs: NO_STALL_MS,
                        maxAttempts: 4,
                        retryBackoffMs: 0,
                    }),
                    /bad-hash\.bin does not match its checksum/,
                );
                assert.equal(badHashHits, 1);

                const oversizedManifest = makeManifest({ "oversized.bin": expected });

                await assert.rejects(
                    downloadModelBundle({
                        base,
                        files: ["oversized.bin"],
                        manifest: oversizedManifest,
                        target: join(dir, "oversized"),
                        signal: AbortSignal.timeout(10_000),
                        onProgress: () => {},
                        stallTimeoutMs: NO_STALL_MS,
                        maxAttempts: 4,
                        retryBackoffMs: 0,
                    }),
                    /oversized\.bin is larger than it should be/,
                );
                assert.equal(oversizedHits, 1);

                // Direct downloadVerifiedFile check: never writes past expected.bytes.
                const directDir = join(dir, "direct");

                mkdirSync(directDir, { recursive: true });
                await assert.rejects(
                    downloadVerifiedFile(
                        base,
                        "oversized.bin",
                        { bytes: expected.length, sha256: sha256(expected) },
                        directDir,
                        AbortSignal.timeout(10_000),
                        () => {},
                        { stallTimeoutMs: NO_STALL_MS, maxAttempts: 2, retryBackoffMs: 0 },
                    ),
                    /oversized\.bin is larger than it should be/,
                );
                assert.ok(readFileSync(join(directDir, "oversized.bin")).length <= expected.length);
                rmSync(directDir, { recursive: true, force: true });

                const missingManifest = makeManifest({ "missing.bin": expected });

                await assert.rejects(
                    downloadModelBundle({
                        base,
                        files: ["missing.bin"],
                        manifest: missingManifest,
                        target: join(dir, "missing"),
                        signal: AbortSignal.timeout(10_000),
                        onProgress: () => {},
                        stallTimeoutMs: NO_STALL_MS,
                        maxAttempts: 4,
                        retryBackoffMs: 0,
                    }),
                    /missing\.bin: the download answered 404/,
                );
                assert.equal(missingHits, 1);

                assert.deepEqual(readdirSync(dir), []);
            });
        },
    );
});

test("retries transient HTTP 503 responses and resumes from partial bytes", async () => {
    const payload = randomBytes(24 * 1024);
    const split = 8 * 1024;
    const partialSaved = deferred();
    let attempts = 0;

    await withServer(
        (req, res) => {
            if (req.url !== "/model.onnx") {
                res.writeHead(404).end();

                return;
            }

            attempts += 1;

            if (attempts === 1) {
                res.writeHead(200, { "content-length": String(payload.length) });
                res.write(payload.subarray(0, split));
                void partialSaved.promise.then(() => {
                    req.socket.destroy();
                });

                return;
            }

            if (attempts === 2) {
                res.writeHead(503).end("busy");

                return;
            }

            const start = parseRangeStart(req.headers.range);

            assert.equal(start, split);
            const tail = payload.subarray(start);

            res.writeHead(206, {
                "content-length": String(tail.length),
                "content-range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
            });
            res.end(tail);
        },
        async (base) => {
            await withTempDir(async (dir) => {
                let received = 0;

                await downloadVerifiedFile(
                    base,
                    "model.onnx",
                    { bytes: payload.length, sha256: sha256(payload) },
                    dir,
                    AbortSignal.timeout(10_000),
                    (delta) => {
                        received += delta;

                        if (received >= split) {
                            partialSaved.resolve();
                        }
                    },
                    { stallTimeoutMs: NO_STALL_MS, retryBackoffMs: 0 },
                );

                assert.equal(attempts, 3);
                assert.equal(received, payload.length);
                assert.deepEqual(readFileSync(join(dir, "model.onnx")), payload);
            });
        },
    );
});

test("caller abort stops a stalled download promptly without retrying or leaving staging folders", async () => {
    const payload = randomBytes(16 * 1024);
    const controller = new AbortController();
    let attempts = 0;
    let abortedAt = 0;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;

    await withServer(
        (req, res) => {
            if (req.url !== "/slow.onnx") {
                res.writeHead(404).end();

                return;
            }

            attempts += 1;
            res.writeHead(200, { "content-length": String(payload.length) });
            res.write(payload.subarray(0, 1024), () => {
                // Start the abort timer only after the server has received the request and flushed partial bytes.
                abortTimer = setTimeout(() => {
                    abortedAt = performance.now();
                    controller.abort(new Error("cancelled by user"));
                }, 20);
            });
        },
        async (base) => {
            await withTempDir(async (dir) => {
                try {
                    await assert.rejects(
                        downloadModelBundle({
                            base,
                            files: ["slow.onnx"],
                            manifest: makeManifest({ "slow.onnx": payload }),
                            target: join(dir, "model"),
                            signal: controller.signal,
                            onProgress: () => {},
                            stallTimeoutMs: NO_STALL_MS,
                            retryBackoffMs: 1_000,
                        }),
                        /cancelled by user/,
                    );
                } finally {
                    if (abortTimer !== undefined) {
                        clearTimeout(abortTimer);
                    }
                }

                assert.ok(abortedAt > 0, "expected abort to fire after partial response was sent");

                const elapsedAfterAbort = performance.now() - abortedAt;

                assert.equal(attempts, 1);
                assert.ok(
                    elapsedAfterAbort < 2000,
                    `expected prompt abort, took ${elapsedAfterAbort.toFixed(0)} ms`,
                );
                assert.deepEqual(readdirSync(dir), []);
            });
        },
    );
});
