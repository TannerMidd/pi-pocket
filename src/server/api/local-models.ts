/**
 * For a module that runs a model on this server: a release downloaded against a pinned manifest of SHA-256 sums, put in
 * place in one step, its state for a card, and a child process that answers in lines of JSON. The model, its release, and
 * its engine script are the module's own. `host.installOnnxRuntime` installs the ONNX runtime that an engine loads.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { ONNX_RUNTIME_NODE_VERSION } from "./onnx-runtime.ts";

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_REDIRECTS = 5;

/** How long one setup may take, unless the model is large. */
export const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** Idle timeout before unloading an engine child process. */
export const DEFAULT_IDLE_MS = 3 * 60_000;
/** Abort a download attempt if no body bytes arrive for this long. */
export const DOWNLOAD_STALL_MS = 15_000;
/** Maximum attempts per file before failing a model download. */
export const DOWNLOAD_MAX_ATTEMPTS = 5;
/** Base delay before retrying a stalled or interrupted download attempt. */
export const DOWNLOAD_RETRY_BACKOFF_MS = 500;

export interface DownloadRetryOptions {
    /** Abort an attempt if no body bytes arrive for this long. */
    stallTimeoutMs?: number;
    /** Maximum attempts per file before failing. */
    maxAttempts?: number;
    /** Base delay between retry attempts, scaled by attempt number. */
    retryBackoffMs?: number;
    fetchImpl?: typeof fetch;
}

class FatalDownloadError extends Error {}

/** Where a local model stands, as Pocket Models shows it. */
export type LocalModelState = "missing" | "installing" | "ready" | "failed" | "unavailable";

/** A release's `manifest.json`: its version, and each file's size and SHA-256. */
export type ModelManifest = {
    schemaVersion?: unknown;
    version: string;
    sampleRate?: number;
    files: Record<string, { bytes: number; sha256: string }>;
};

/** The manifest of the default release, so that its host is a transport and not a trust root. */
export interface ModelPin {
    readonly version: string;
    readonly bytes: number;
    readonly sha256: string;
}

/** What a module's `status` route gives the model's card. */
export interface LocalModelStatus {
    state: LocalModelState;
    detail: string;
    model: string;
    sizeMb: number;
    version?: string;
    latestVersion: string;
    updateAvailable?: boolean;
    updateError?: string;
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** On Linux, cap glibc arenas and trim thresholds at 1 MB to keep engine RSS low. */
function engineEnv(): NodeJS.ProcessEnv {
    if (process.platform !== "linux") {
        return process.env;
    }

    return {
        ...process.env,
        MALLOC_ARENA_MAX: "2",
        MALLOC_MMAP_THRESHOLD_: "1048576",
        MALLOC_TRIM_THRESHOLD_: "1048576",
    };
}

/** Follow redirects manually so an HTTPS download can never downgrade to HTTP or another scheme. */
export async function fetchKeepingHttps(
    url: string,
    signal: AbortSignal,
    fetchImpl: typeof fetch = fetch,
    headers?: HeadersInit,
): Promise<Response> {
    let current = new URL(url);

    for (let hop = 0; ; hop += 1) {
        const response = await fetchImpl(current, {
            signal,
            redirect: "manual",
            ...(headers === undefined ? {} : { headers }),
        });
        const location = response.headers.get("location");

        if (response.status < 300 || response.status >= 400 || location === null) {
            return response;
        }

        await response.body?.cancel();

        if (hop >= MAX_REDIRECTS) {
            throw new FatalDownloadError(`${url}: more than ${MAX_REDIRECTS} redirects`);
        }

        const next = new URL(location, current);

        if (
            (next.protocol !== "https:" && next.protocol !== "http:") ||
            (current.protocol === "https:" && next.protocol !== "https:")
        ) {
            throw new FatalDownloadError(`${url}: the download was redirected off HTTPS`);
        }

        current = next;
    }
}

/**
 * Read `manifest.json` of the release at `base`. From `defaultUrl` it must have exactly the pinned bytes. Each of `files`
 * must be in it, with a SHA-256 and a size of at most `maxFileBytes`.
 */
export async function readModelManifest(
    base: string,
    signal: AbortSignal,
    options: {
        feature: string;
        files: readonly string[];
        maxFileBytes: number;
        pin: ModelPin;
        defaultUrl: string;
        fetchImpl?: typeof fetch;
    },
): Promise<ModelManifest> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await fetchKeepingHttps(`${base}/manifest.json`, signal, fetchImpl);

    if (!response.ok) {
        throw new Error(`manifest.json: the download answered ${response.status}`);
    }

    const raw = Buffer.from(await response.arrayBuffer());

    if (raw.length === 0 || raw.length > MAX_MANIFEST_BYTES) {
        throw new Error("manifest.json is empty or too large");
    }

    if (
        base === options.defaultUrl &&
        (raw.length !== options.pin.bytes || sha256(raw) !== options.pin.sha256)
    ) {
        throw new Error("manifest.json does not match its pinned checksum");
    }

    const manifest = JSON.parse(raw.toString("utf8")) as ModelManifest;

    if (
        manifest.schemaVersion !== 1 ||
        typeof manifest.files !== "object" ||
        manifest.files === null
    ) {
        throw new Error(`manifest.json has a schema ${options.feature} does not know`);
    }

    for (const name of options.files) {
        const entry = manifest.files[name];

        if (
            typeof entry !== "object" ||
            entry === null ||
            !Number.isSafeInteger(entry.bytes) ||
            entry.bytes <= 0 ||
            entry.bytes > options.maxFileBytes ||
            !/^[0-9a-f]{64}$/.test(String(entry.sha256))
        ) {
            throw new Error(`manifest.json has no valid entry for ${name}`);
        }
    }

    return manifest;
}

function isRetryableStatus(status: number): boolean {
    return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function parseContentLength(header: string | null): number | undefined {
    if (header === null || !/^\d+$/.test(header.trim())) {
        return undefined;
    }

    const value = Number(header.trim());

    return Number.isSafeInteger(value) ? value : undefined;
}

function parseContentRange(
    header: string | null,
): { start: number; end: number; total: number | undefined } | undefined {
    if (header === null) {
        return undefined;
    }

    const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());

    if (match === null) {
        return undefined;
    }

    const start = Number(match[1]);
    const end = Number(match[2]);
    const total = match[3] === "*" ? undefined : Number(match[3]);

    if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        end < start ||
        (total !== undefined && !Number.isSafeInteger(total))
    ) {
        return undefined;
    }

    return { start, end, total };
}

function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
        return Promise.reject(signal.reason ?? new Error("Download aborted"));
    }

    if (ms <= 0) {
        return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason ?? new Error("Download aborted"));
        };

        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);

        signal.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * Download one file into `folder` and check its size and SHA-256. A stalled or cut download goes on where it stopped, in
 * `maxAttempts` attempts at most. `got` hears each number of bytes, a negative one when it starts again.
 */
export async function downloadVerifiedFile(
    base: string,
    name: string,
    expected: { bytes: number; sha256: string },
    folder: string,
    signal: AbortSignal,
    got: (bytes: number) => void,
    options: DownloadRetryOptions = {},
): Promise<void> {
    if (signal.aborted) {
        throw signal.reason ?? new Error("Download aborted");
    }

    const stallTimeoutMs = options.stallTimeoutMs ?? DOWNLOAD_STALL_MS;
    const maxAttempts = Math.max(1, options.maxAttempts ?? DOWNLOAD_MAX_ATTEMPTS);
    const retryBackoffMs = options.retryBackoffMs ?? DOWNLOAD_RETRY_BACKOFF_MS;
    const fetchImpl = options.fetchImpl ?? fetch;
    const handle = await open(join(folder, name), "w", 0o600);
    let hash = createHash("sha256");
    let size = 0;

    try {
        for (let attempt = 1; ; attempt += 1) {
            const attemptController = new AbortController();

            const onOuterAbort = () => {
                attemptController.abort(signal.reason);
            };

            let stalled = false;
            let watchdog: ReturnType<typeof setTimeout> | undefined;
            let response: Response | undefined;
            let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
            let streamDone = false;
            let shouldRetry = false;

            const clearWatchdog = () => {
                if (watchdog !== undefined) {
                    clearTimeout(watchdog);
                    watchdog = undefined;
                }
            };

            const resetWatchdog = () => {
                clearWatchdog();
                watchdog = setTimeout(() => {
                    stalled = true;
                    attemptController.abort(
                        new Error(`${name}: download stalled (no data for ${stallTimeoutMs} ms)`),
                    );
                }, stallTimeoutMs);
            };

            signal.addEventListener("abort", onOuterAbort, { once: true });

            try {
                if (signal.aborted) {
                    throw signal.reason ?? new Error("Download aborted");
                }

                const headers = size > 0 ? { range: `bytes=${size}-` } : undefined;

                resetWatchdog();
                response = await fetchKeepingHttps(
                    `${base}/${name}`,
                    attemptController.signal,
                    fetchImpl,
                    headers,
                );

                if (response.status === 416) {
                    clearWatchdog();
                    await response.body?.cancel().catch(() => {});
                    streamDone = true;

                    if (size === expected.bytes) {
                        break;
                    }

                    throw new FatalDownloadError(`${name}: the download answered 416`);
                }

                if (!response.ok) {
                    clearWatchdog();
                    await response.body?.cancel().catch(() => {});
                    streamDone = true;

                    const message = `${name}: the download answered ${response.status}`;

                    if (isRetryableStatus(response.status)) {
                        throw new Error(message);
                    }

                    throw new FatalDownloadError(message);
                }

                if (response.body === null) {
                    clearWatchdog();
                    streamDone = true;

                    throw new FatalDownloadError(
                        `${name}: the download answered ${response.status}`,
                    );
                }

                if (response.status === 200 && response.headers.get("content-encoding") === null) {
                    const contentLength = parseContentLength(
                        response.headers.get("content-length"),
                    );

                    if (contentLength !== undefined && contentLength > expected.bytes) {
                        throw new FatalDownloadError(`${name} is larger than it should be`);
                    }

                    if (contentLength !== undefined && contentLength < expected.bytes) {
                        throw new FatalDownloadError(`${name} does not match its checksum`);
                    }
                }

                if (size > 0 && response.status === 200) {
                    // The server ignored Range and returned the full file; truncate and restart from byte 0.
                    clearWatchdog();

                    try {
                        await handle.truncate(0);
                    } catch (truncateError) {
                        throw new FatalDownloadError(
                            truncateError instanceof Error
                                ? truncateError.message
                                : String(truncateError),
                        );
                    }

                    got(-size);
                    size = 0;
                    hash = createHash("sha256");
                } else if (size > 0 && response.status === 206) {
                    const contentRangeHeader = response.headers.get("content-range");

                    if (contentRangeHeader !== null) {
                        const range = parseContentRange(contentRangeHeader);

                        if (range === undefined || range.start !== size) {
                            throw new FatalDownloadError(
                                `${name}: the download answered an unexpected Content-Range (${contentRangeHeader})`,
                            );
                        }

                        if (range.total !== undefined && range.total > expected.bytes) {
                            throw new FatalDownloadError(`${name} is larger than it should be`);
                        }

                        if (range.total !== undefined && range.total < expected.bytes) {
                            throw new FatalDownloadError(`${name} does not match its checksum`);
                        }
                    }
                } else if (size > 0) {
                    throw new FatalDownloadError(
                        `${name}: the download answered ${response.status}`,
                    );
                }

                reader = response.body.getReader();
                resetWatchdog();

                for (;;) {
                    const { done, value } = await reader.read();

                    if (done) {
                        streamDone = true;
                        break;
                    }

                    if (value.byteLength === 0) {
                        continue;
                    }

                    clearWatchdog();

                    if (size + value.byteLength > expected.bytes) {
                        throw new FatalDownloadError(`${name} is larger than it should be`);
                    }

                    // Write at the exact offset so disk bytes, size, and SHA-256 stay in lockstep across retries.
                    let written = 0;

                    try {
                        while (written < value.byteLength) {
                            const result = await handle.write(
                                value,
                                written,
                                value.byteLength - written,
                                size + written,
                            );

                            written += result.bytesWritten;
                        }
                    } catch (writeError) {
                        throw new FatalDownloadError(
                            writeError instanceof Error ? writeError.message : String(writeError),
                        );
                    }

                    size += value.byteLength;
                    hash.update(value);
                    got(value.byteLength);

                    if (signal.aborted) {
                        throw signal.reason ?? new Error("Download aborted");
                    }

                    resetWatchdog();
                }

                clearWatchdog();

                if (signal.aborted) {
                    throw signal.reason ?? new Error("Download aborted");
                }

                if (stalled) {
                    throw new Error(`${name}: download stalled (no data for ${stallTimeoutMs} ms)`);
                }

                if (size === expected.bytes || response.status === 200) {
                    break;
                }

                throw new Error(
                    `${name}: download ended early after ${size} of ${expected.bytes} bytes`,
                );
            } catch (error) {
                if (signal.aborted) {
                    throw signal.reason ?? error;
                }

                if (error instanceof FatalDownloadError) {
                    throw error;
                }

                const failure = stalled
                    ? new Error(`${name}: download stalled (no data for ${stallTimeoutMs} ms)`)
                    : error;

                if (attempt >= maxAttempts) {
                    throw failure;
                }

                shouldRetry = true;
            } finally {
                clearWatchdog();
                signal.removeEventListener("abort", onOuterAbort);

                if (!streamDone) {
                    if (!attemptController.signal.aborted) {
                        attemptController.abort();
                    }

                    if (reader !== undefined) {
                        await reader.cancel().catch(() => {});
                    } else if (response !== undefined) {
                        await response.body?.cancel().catch(() => {});
                    }
                }

                reader?.releaseLock();
            }

            if (shouldRetry) {
                await waitForRetry(retryBackoffMs * attempt, signal);
            }
        }
    } finally {
        await handle.close();
    }

    if (size !== expected.bytes || hash.digest("hex") !== expected.sha256) {
        throw new Error(`${name} does not match its checksum`);
    }
}

/** Whether a folder, which must not be a link, has an `onnxruntime-node` that resolves. */
export function hasOnnxRuntime(dir: string): boolean {
    const pkg = join(dir, "package.json");

    if (!existsSync(pkg)) {
        return false;
    }

    try {
        if (lstatSync(dir).isSymbolicLink()) {
            return false;
        }

        const req = createRequire(pkg);

        req.resolve("onnxruntime-node");

        return true;
    } catch {
        return false;
    }
}

/** Stage beside `target` and swap atomically; restores the previous folder if replacement fails. */
export async function swapIn(
    target: string,
    fill: (folder: string) => Promise<void>,
): Promise<void> {
    const suffix = `${process.pid}-${Date.now()}`;
    const staging = `${target}.staging-${suffix}`;
    const retired = `${target}.replaced-${suffix}`;
    let aside = false;

    mkdirSync(staging, { recursive: true, mode: 0o700 });

    try {
        await fill(staging);

        if (existsSync(target)) {
            if (lstatSync(target).isSymbolicLink()) {
                throw new Error(`${target} is a symbolic link; refusing to replace it`);
            }

            renameSync(target, retired);
            aside = true;
        }

        renameSync(staging, target);
    } catch (error) {
        if (aside && !existsSync(target)) {
            try {
                renameSync(retired, target);
                aside = false;
            } catch {
                // The old folder stays where it is, beside the target.
            }
        }

        throw error;
    } finally {
        rmSync(staging, { recursive: true, force: true });

        if (aside && existsSync(target)) {
            rmSync(retired, { recursive: true, force: true });
        }
    }
}

/** Download the files of a manifest, and put them at `target` in one step once each is checked. */
export async function downloadModelBundle(
    options: {
        base: string;
        files: readonly string[];
        manifest: ModelManifest;
        target: string;
        signal: AbortSignal;
        onProgress: (step: string) => void;
    } & DownloadRetryOptions,
): Promise<void> {
    const total = options.files.reduce((sum, name) => sum + options.manifest.files[name]!.bytes, 0);

    await swapIn(options.target, async (folder) => {
        let done = 0;
        let told = 0;

        const tell = () => {
            options.onProgress(
                `Downloading the model: ${Math.round(done / 1e6)} of ${Math.round(total / 1e6)} MB…`,
            );
        };

        tell();

        for (const name of options.files) {
            await downloadVerifiedFile(
                options.base,
                name,
                options.manifest.files[name]!,
                folder,
                options.signal,
                (bytes) => {
                    done += bytes;

                    // Throttle progress updates to once per second.
                    if (Date.now() - told > 1000) {
                        told = Date.now();
                        tell();
                    }
                },
                {
                    stallTimeoutMs: options.stallTimeoutMs,
                    maxAttempts: options.maxAttempts,
                    retryBackoffMs: options.retryBackoffMs,
                    fetchImpl: options.fetchImpl,
                },
            );
        }

        await writeFile(
            join(folder, "manifest.json"),
            `${JSON.stringify(options.manifest, null, 2)}\n`,
            { mode: 0o600 },
        );
    });
}

/** The version in the `manifest.json` of an installed model. */
export function readInstalledVersion(modelDir: string): string | undefined {
    const manifestPath = join(modelDir, "manifest.json");

    if (!existsSync(manifestPath)) {
        return undefined;
    }

    try {
        const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown };

        return typeof parsed.version === "string" && parsed.version.trim() !== ""
            ? parsed.version.trim()
            : undefined;
    } catch {
        return undefined;
    }
}

/** The status of a model, in the words that each local model uses. */
export function buildModelStatus(options: {
    unsupportedReason: string | undefined;
    installing: boolean;
    step: string;
    ready: boolean;
    version: string | undefined;
    latestVersion: string;
    failure: string | undefined;
    model: string;
    sizeMb: number;
    modelLabel: string;
    readySentence: string;
    hasReusableRuntime: boolean;
}): LocalModelStatus {
    const version = options.ready ? options.version : undefined;
    const updateAvailable = options.ready && version !== options.latestVersion;
    const state: LocalModelState =
        options.unsupportedReason !== undefined
            ? "unavailable"
            : options.installing
              ? "installing"
              : options.ready
                ? "ready"
                : options.failure !== undefined
                  ? "failed"
                  : "missing";
    const detail = {
        unavailable:
            options.unsupportedReason ?? "The local ONNX runtime has no build for this platform.",
        installing: options.step,
        ready: updateAvailable
            ? version !== undefined
                ? `Set up (v${version}). Update to v${options.latestVersion} available.`
                : `Set up. Update to v${options.latestVersion} available.`
            : version !== undefined
              ? `Set up (v${version}). ${options.readySentence}`
              : `Set up. ${options.readySentence}`,
        failed: `Setup failed: ${options.failure}`,
        missing: options.hasReusableRuntime
            ? `Set up downloads the ${options.modelLabel} (about ${options.sizeMb} MB) and reuses the local ONNX runtime.`
            : `Set up installs onnxruntime-node ${ONNX_RUNTIME_NODE_VERSION} and downloads the ${options.modelLabel} (about ${options.sizeMb} MB).`,
    }[state];

    return {
        state,
        detail,
        model: options.model,
        sizeMb: options.sizeMb,
        ...(version === undefined ? {} : { version }),
        latestVersion: options.latestVersion,
        ...(updateAvailable ? { updateAvailable: true } : {}),
        ...(state === "ready" && options.failure !== undefined
            ? { updateError: options.failure }
            : {}),
    };
}

/** What `createJsonLineEngine` runs, and what it does with each line. */
export interface JsonLineEngineOptions<TReady> {
    /** The engine's name in the error when it exits, such as "The speech engine". */
    engineLabel: string;
    /** The error of `start()` once `stopSignal` is aborted. */
    offMessage: string;
    missingRuntimeMessage: string;
    stopSignal: AbortSignal;
    scriptPath: string;
    runtimeDir: () => string | undefined;
    /** What follows `[scriptPath, runtimeDir]` on the command line. */
    args: readonly string[];
    onReady: (message: Record<string, unknown>) => TReady;
    /** Gets each JSON line that is neither `{ ready }` nor `{ fatal }`. */
    onMessage: (message: Record<string, unknown>) => void;
    /** Called each time the engine stops: asked to, on its exit, on a failed spawn, or on a broken pipe. */
    onQuit: () => void;
}

/** A running engine: `start` starts it once, and `quit` ends it until the next `start`. */
export interface JsonLineEngine<TReady> {
    start(): Promise<TReady>;
    isRunning(): boolean;
    send(payload: unknown): boolean;
    quit(): void;
}

/**
 * One child process of this Node.js that runs `scriptPath`, takes a line of JSON for each request, and prints one for
 * each answer. Its first line is `{ "ready": true }`, or `{ "fatal": "why" }`. It ends with `stopSignal`.
 */
export function createJsonLineEngine<TReady>(
    options: JsonLineEngineOptions<TReady>,
): JsonLineEngine<TReady> {
    let engine: ChildProcessWithoutNullStreams | undefined;
    let ready: Promise<TReady> | undefined;

    function quit(): void {
        const current = engine;

        engine = undefined;
        ready = undefined;
        current?.kill();
        options.onQuit();
    }

    function start(): Promise<TReady> {
        if (ready !== undefined) {
            return ready;
        }

        if (options.stopSignal.aborted) {
            return Promise.reject(new Error(options.offMessage));
        }

        const runtimeDir = options.runtimeDir();

        if (runtimeDir === undefined) {
            return Promise.reject(new Error(options.missingRuntimeMessage));
        }

        const child = spawn(process.execPath, [options.scriptPath, runtimeDir, ...options.args], {
            env: engineEnv(),
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        });
        let buffer = "";
        let said = "";

        engine = child;
        // A write to a dead child's pipe emits EPIPE on stdin; handle it so Node never exits the server.
        child.stdin.on("error", () => {
            if (engine === child) {
                quit();
            }
        });
        ready = new Promise<TReady>((resolve, reject) => {
            child.stdout.on("data", (chunk: Buffer) => {
                buffer += chunk.toString("utf8");

                let end: number;

                while ((end = buffer.indexOf("\n")) !== -1) {
                    const line = buffer.slice(0, end);

                    buffer = buffer.slice(end + 1);

                    let message: Record<string, unknown>;

                    // Only the engine's own answers are JSON: native library output is ignored.
                    try {
                        const parsed: unknown = JSON.parse(line);

                        if (parsed === null || typeof parsed !== "object") {
                            continue;
                        }

                        message = parsed as Record<string, unknown>;
                    } catch {
                        continue;
                    }

                    if (message.ready) {
                        resolve(options.onReady(message));
                    } else if (message.fatal !== undefined) {
                        reject(new Error(String(message.fatal)));
                    } else {
                        options.onMessage(message);
                    }
                }
            });
            child.stderr.on("data", (chunk: Buffer) => {
                said = (said + chunk.toString("utf8")).slice(-500);
            });
            child.once("error", (error) => {
                reject(error);

                if (engine === child) {
                    quit();
                }
            });
            child.once("exit", (code) => {
                reject(
                    new Error(
                        `${options.engineLabel} exited (${code ?? "signal"}): ${said.trim()}`,
                    ),
                );

                if (engine === child) {
                    quit();
                }
            });
        });
        ready.catch(() => {});

        return ready;
    }

    function send(payload: unknown): boolean {
        const child = engine;

        if (
            child === undefined ||
            options.stopSignal.aborted ||
            child.stdin.destroyed ||
            !child.stdin.writable
        ) {
            return false;
        }

        try {
            child.stdin.write(`${JSON.stringify(payload)}\n`);

            return true;
        } catch {
            if (engine === child) {
                quit();
            }

            return false;
        }
    }

    return {
        start,
        isRunning: () => engine !== undefined,
        send,
        quit,
    };
}
