/**
 * Hush: dictation recognised on this server, with no audio sent to anyone. The mic in the message box records in the
 * browser and streams to a local speech engine (ONNX Runtime with Useful Sensors' Moonshine Base int8 model and Silero
 * VAD, on the CPU); Set up reuses Pulse Nano's local ONNX runtime when present (or installs `onnxruntime-node`) and
 * downloads the model (about 74 MB) from the TannerMidd/hush-models release, each file checked against a pinned
 * manifest of SHA-256 sums. Audio and words stay in memory, and after setup it uses no network.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
    createWriteStream,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
// Types only: at run time this module uses nothing of Pi Pocket's but the host and web, as a drop-in would.
import type { ExtensionWeb, PocketHost } from "../host.ts";

/** Pinned ONNX runtime package, matching Pulse Nano so an existing install is reused with zero extra download. */
const ORT_PACKAGE = { name: "onnxruntime-node", version: "1.31.1" };
/** The model's folder in `<dataDir>/models/hush/`. */
const MODEL_NAME = "moonshine-base-int8";
/** The release that hosts `manifest.json` and the files it lists: PI_POCKET_HUSH_URL names a mirror. */
const DEFAULT_MODELS_URL = "https://github.com/TannerMidd/hush-models/releases/download/v0.3.1";
/** The default release's manifest, pinned: its host is a transport, not a trust root. */
const PINNED_MANIFEST = Object.freeze({
    version: "0.3.1",
    bytes: 801,
    sha256: "bdaac6846089565e5a730abb2e2d9378b20aa27ca44091bf2c61ba02d8a9a197",
});
/** The files the engine loads: the manifest must list each. */
const MODEL_FILES = [
    "encoder_model_quantized.onnx",
    "decoder_model_merged_quantized.onnx",
    "vocab.json",
    "silero_vad.onnx",
] as const;
/** About what the files weigh, for the sheet before the manifest is read. */
const MODEL_MB = 74;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 512 * 1024 ** 2;
/** Where `onnxruntime-node` has prebuilt CPU binaries (matches Pulse Nano). */
const PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64", "win32-x64", "win32-arm64"];
const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** The engine stops after this long with nobody dictating, and gives its memory back. */
const IDLE_MS = 3 * 60_000;
/** A dictation that sends nothing for this long is closed. */
const STREAM_IDLE_MS = 30_000;
const MAX_STREAMS = 8;
/** Pieces of one dictation that may wait for the engine at once. */
const MAX_WAITING = 4;
/** The most audio one request carries: 4 seconds of 16 kHz 16-bit mono, in base64. */
const MAX_PCM = 4 * Math.ceil((16_000 * 2 * 4) / 3);

/**
 * The engine's environment. On Linux, glibc's allocator gets two arenas, not one for each thread, and gives large
 * blocks and free memory at the top of the heap back to the OS past 1 MB: the engine's idle and peak memory are lower,
 * and its output is the same. Other systems ignore these variables, so they get none.
 */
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

type State = "missing" | "installing" | "ready" | "failed" | "unavailable";
type Heard = { final: string[]; partial: string };
type Pending = { resolve: (answer: Heard) => void; reject: (error: Error) => void };

/** The npm that came with this Node, else the one on the PATH. */
function npm(): { command: string; args: string[]; shell: boolean } {
    const bin = dirname(process.execPath);
    const cli =
        process.platform === "win32"
            ? join(bin, "node_modules", "npm", "bin", "npm-cli.js")
            : join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");

    if (existsSync(cli)) {
        return { command: process.execPath, args: [cli], shell: false };
    }

    return {
        command: process.platform === "win32" ? "npm.cmd" : "npm",
        args: [],
        shell: process.platform === "win32",
    };
}

function run(
    command: string,
    args: string[],
    options: { cwd: string; shell: boolean },
    signal: AbortSignal,
) {
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        ONNXRUNTIME_NODE_INSTALL: "skip",
        NPM_CONFIG_UPDATE_NOTIFIER: "false",
        NPM_CONFIG_FUND: "false",
        NPM_CONFIG_AUDIT: "false",
    };
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";

    // This Node's own folder first: npm then runs on the same `node`.
    env[pathKey] =
        `${dirname(process.execPath)}${process.platform === "win32" ? ";" : ":"}${env[pathKey] ?? ""}`;

    return new Promise<void>((resolve, reject) => {
        const child = spawn(command, args, {
            cwd: options.cwd,
            shell: options.shell,
            env,
            stdio: ["ignore", "pipe", "pipe"],
            signal,
        });
        let tail = "";

        const keep = (chunk: Buffer) => {
            tail = (tail + chunk.toString("utf8")).slice(-2000);
        };

        child.stdout.on("data", keep);
        child.stderr.on("data", keep);
        child.once("error", reject);
        child.once("close", (code) =>
            code === 0
                ? resolve()
                : reject(new Error(`npm exited with ${code ?? "a signal"}: ${tail.trim()}`)),
        );
    });
}

type Manifest = { version: string; files: Record<string, { bytes: number; sha256: string }> };

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/** Redirects one download may follow. */
const MAX_REDIRECTS = 5;

/**
 * Fetch `url` and follow its redirects by hand: no hop may leave HTTPS once on it, nor go to anything but HTTP(S),
 * so an HTTPS release cannot pass through plain HTTP on its way to the file.
 */
export async function fetchKeepingHttps(
    url: string,
    signal: AbortSignal,
    fetchImpl: typeof fetch = fetch,
): Promise<Response> {
    let current = new URL(url);

    for (let hop = 0; ; hop += 1) {
        const response = await fetchImpl(current, { signal, redirect: "manual" });
        const location = response.headers.get("location");

        if (response.status < 300 || response.status >= 400 || location === null) {
            return response;
        }

        await response.body?.cancel();

        if (hop >= MAX_REDIRECTS) {
            throw new Error(`${url}: more than ${MAX_REDIRECTS} redirects`);
        }

        const next = new URL(location, current);

        if (
            (next.protocol !== "https:" && next.protocol !== "http:") ||
            (current.protocol === "https:" && next.protocol !== "https:")
        ) {
            throw new Error(`${url}: the download was redirected off HTTPS`);
        }

        current = next;
    }
}

/** Read and check `manifest.json`: against the pin for the default release, and its entries' shape always. */
async function readManifest(base: string, signal: AbortSignal): Promise<Manifest> {
    const response = await fetchKeepingHttps(`${base}/manifest.json`, signal);

    if (!response.ok) {
        throw new Error(`manifest.json: the download answered ${response.status}`);
    }

    const raw = Buffer.from(await response.arrayBuffer());

    if (raw.length === 0 || raw.length > MAX_MANIFEST_BYTES) {
        throw new Error("manifest.json is empty or too large");
    }

    if (
        base === DEFAULT_MODELS_URL &&
        (raw.length !== PINNED_MANIFEST.bytes || sha256(raw) !== PINNED_MANIFEST.sha256)
    ) {
        throw new Error("manifest.json does not match its pinned checksum");
    }

    const manifest = JSON.parse(raw.toString("utf8")) as Manifest & { schemaVersion?: unknown };

    if (
        manifest.schemaVersion !== 1 ||
        typeof manifest.files !== "object" ||
        manifest.files === null
    ) {
        throw new Error("manifest.json has a schema Hush does not know");
    }

    for (const name of MODEL_FILES) {
        const entry = manifest.files[name];

        if (
            typeof entry !== "object" ||
            entry === null ||
            !Number.isSafeInteger(entry.bytes) ||
            entry.bytes <= 0 ||
            entry.bytes > MAX_FILE_BYTES ||
            !/^[0-9a-f]{64}$/.test(String(entry.sha256))
        ) {
            throw new Error(`manifest.json has no valid entry for ${name}`);
        }
    }

    return manifest;
}

/** Download one file into `folder`, and check its size and SHA-256 as it comes. `got` hears each piece's size. */
async function download(
    base: string,
    name: string,
    expected: { bytes: number; sha256: string },
    folder: string,
    signal: AbortSignal,
    got: (bytes: number) => void,
) {
    const response = await fetchKeepingHttps(`${base}/${name}`, signal);

    if (!response.ok || response.body === null) {
        throw new Error(`${name}: the download answered ${response.status}`);
    }

    const hash = createHash("sha256");
    let size = 0;
    const counted = Readable.fromWeb(response.body as never).on("data", (chunk: Buffer) => {
        size += chunk.length;
        hash.update(chunk);
        got(chunk.length);

        if (size > expected.bytes) {
            counted.destroy(new Error(`${name} is larger than it should be`));
        }
    });

    await pipeline(counted, createWriteStream(join(folder, name), { mode: 0o600 }), {
        signal,
    });

    if (size !== expected.bytes || hash.digest("hex") !== expected.sha256) {
        throw new Error(`${name} does not match its checksum`);
    }
}

/** Check whether `dir` has a working `onnxruntime-node` install. */
function hasRuntime(dir: string): boolean {
    const pkg = join(dir, "package.json");

    if (!existsSync(pkg)) {
        return false;
    }

    try {
        if (lstatSync(dir).isSymbolicLink()) {
            return false;
        }

        const req = createRequire(pkg);

        req.resolve(ORT_PACKAGE.name);

        return true;
    } catch {
        return false;
    }
}

/**
 * Fill a folder beside `target`, then put it in the place of `target` at once: a setup cut off leaves nothing half done.
 * The old `target` waits aside until the new one is in place, and comes back if the swap fails.
 */
export async function swapIn(target: string, fill: (folder: string) => Promise<void>) {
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

export default function createHush(host: PocketHost, web?: ExtensionWeb) {
    if (web === undefined || typeof host.dataDir !== "string") {
        return;
    }

    const home = join(host.dataDir, "models", "hush");
    const ownRuntime = join(home, "runtime");
    const sharedRuntime = join(host.dataDir, "models", "pulse-nano-runtime");
    const model = join(home, MODEL_NAME);
    const base = (process.env.PI_POCKET_HUSH_URL?.trim() || DEFAULT_MODELS_URL).replace(/\/+$/, "");
    const platform = `${process.platform}-${process.arch}`;
    const stop = new AbortController();
    let failure: string | undefined;
    let installing: Promise<void> | undefined;
    let step = "";

    const activeRuntime = (): string | undefined =>
        hasRuntime(ownRuntime) ? ownRuntime : hasRuntime(sharedRuntime) ? sharedRuntime : undefined;
    // Accept either `vocab.json` (v0.3.1+) or legacy `tokenizer.json` (v0.3.0) so existing installs stay ready until updated.
    const modelInstalled = () =>
        MODEL_FILES.every((name) =>
            name === "vocab.json"
                ? existsSync(join(model, "vocab.json")) || existsSync(join(model, "tokenizer.json"))
                : existsSync(join(model, name)),
        );
    const installed = () => activeRuntime() !== undefined && modelInstalled();

    const installedVersion = (): string | undefined => {
        const manifestPath = join(model, "manifest.json");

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
    };

    const isUpdateAvailable = (): boolean =>
        modelInstalled() && installedVersion() !== PINNED_MANIFEST.version;

    const status = (): {
        state: State;
        detail: string;
        model: string;
        sizeMb: number;
        version?: string;
        latestVersion: string;
        updateAvailable?: boolean;
        updateError?: string;
    } => {
        const readyNow = installed();
        const version = readyNow ? installedVersion() : undefined;
        const updateAvailable = readyNow && version !== PINNED_MANIFEST.version;
        const state: State = !PLATFORMS.includes(platform)
            ? "unavailable"
            : installing !== undefined
              ? "installing"
              : readyNow
                ? "ready"
                : failure !== undefined
                  ? "failed"
                  : "missing";
        const detail = {
            unavailable: `The local ONNX runtime has no build for ${platform}.`,
            installing: step,
            ready: updateAvailable
                ? version !== undefined
                    ? `Set up (v${version}). Update to v${PINNED_MANIFEST.version} available.`
                    : `Set up. Update to v${PINNED_MANIFEST.version} available.`
                : version !== undefined
                  ? `Set up (v${version}). Dictation runs on this server.`
                  : "Set up. Dictation runs on this server.",
            failed: `Setup failed: ${failure}`,
            missing:
                activeRuntime() !== undefined
                    ? `Set up downloads the Moonshine Base model (about ${MODEL_MB} MB) and reuses the local ONNX runtime.`
                    : `Set up installs ${ORT_PACKAGE.name} ${ORT_PACKAGE.version} and downloads the Moonshine Base model (about ${MODEL_MB} MB).`,
        }[state];

        return {
            state,
            detail,
            model: MODEL_NAME,
            sizeMb: MODEL_MB,
            ...(version === undefined ? {} : { version }),
            latestVersion: PINNED_MANIFEST.version,
            ...(updateAvailable ? { updateAvailable: true } : {}),
            ...(state === "ready" && failure !== undefined ? { updateError: failure } : {}),
        };
    };

    const changed = () => web.send("status", status());

    function setup(): Promise<void> {
        installing ??= (async () => {
            failure = undefined;
            mkdirSync(home, { recursive: true, mode: 0o700 });

            if (lstatSync(home).isSymbolicLink()) {
                throw new Error("the models folder is a symbolic link");
            }

            const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(INSTALL_TIMEOUT_MS)]);

            if (activeRuntime() === undefined) {
                step = `Installing ${ORT_PACKAGE.name} ${ORT_PACKAGE.version}…`;
                changed();
                await swapIn(ownRuntime, async (folder) => {
                    const { command, args, shell } = npm();

                    await writeFile(
                        join(folder, "package.json"),
                        JSON.stringify({ name: "pocket-hush-runtime", private: true }),
                    );
                    await run(
                        command,
                        [
                            ...args,
                            "install",
                            `${ORT_PACKAGE.name}@${ORT_PACKAGE.version}`,
                            "--save-exact",
                            "--ignore-scripts",
                            "--no-audit",
                            "--no-fund",
                            "--no-update-notifier",
                        ],
                        { cwd: folder, shell },
                        signal,
                    );

                    if (!hasRuntime(folder)) {
                        throw new Error(`${ORT_PACKAGE.name} could not be resolved after install`);
                    }
                });
            }

            if (!modelInstalled() || isUpdateAvailable()) {
                step = "Reading the model's manifest…";
                changed();

                const manifest = await readManifest(base, signal);
                const total = MODEL_FILES.reduce(
                    (sum, name) => sum + manifest.files[name]!.bytes,
                    0,
                );

                await swapIn(model, async (folder) => {
                    let done = 0;
                    let told = 0;

                    const tell = () => {
                        step = `Downloading the model: ${Math.round(done / 1e6)} of ${Math.round(total / 1e6)} MB…`;
                        changed();
                    };

                    tell();

                    for (const name of MODEL_FILES) {
                        await download(
                            base,
                            name,
                            manifest.files[name]!,
                            folder,
                            signal,
                            (bytes) => {
                                done += bytes;

                                // A word to the tabs once a second is enough.
                                if (Date.now() - told > 1000) {
                                    told = Date.now();
                                    tell();
                                }
                            },
                        );
                    }

                    await writeFile(
                        join(folder, "manifest.json"),
                        `${JSON.stringify(manifest, null, 2)}\n`,
                        { mode: 0o600 },
                    );
                });
                quit();
            }
        })()
            .catch((error: unknown) => {
                failure = error instanceof Error ? error.message : String(error);
            })
            .finally(() => {
                installing = undefined;
                changed();
            });

        return installing;
    }

    // ─── The engine ──────────────────────────────────────────────────────────

    let engine: ChildProcessWithoutNullStreams | undefined;
    let ready: Promise<void> | undefined;
    let next = 0;
    const pending = new Map<number, Pending>();
    let idle: ReturnType<typeof setTimeout> | undefined;

    function quit() {
        engine?.kill();
        engine = undefined;
        ready = undefined;

        for (const each of pending.values()) {
            each.reject(new Error("The speech engine stopped."));
        }

        pending.clear();
    }

    function start(): Promise<void> {
        if (ready !== undefined) {
            return ready;
        }

        // This version is gone (turned off, or replaced): a piece still waiting must not start another engine.
        if (stop.signal.aborted) {
            return Promise.reject(new Error("Hush is off."));
        }

        const runtimeDir = activeRuntime();

        if (runtimeDir === undefined) {
            return Promise.reject(new Error("Hush's ONNX runtime is not installed."));
        }

        const child = spawn(
            process.execPath,
            [
                join(import.meta.dirname, "hush", "engine.cjs"),
                runtimeDir,
                model,
                join(home, "cache"),
            ],
            { env: engineEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
        );
        let buffer = "";
        let said = "";

        engine = child;
        ready = new Promise<void>((resolve, reject) => {
            child.stdout.on("data", (chunk: Buffer) => {
                buffer += chunk.toString("utf8");

                let end: number;

                while ((end = buffer.indexOf("\n")) !== -1) {
                    const line = buffer.slice(0, end);

                    buffer = buffer.slice(end + 1);

                    let answer: Partial<Heard> & {
                        id?: number;
                        error?: string;
                        ready?: boolean;
                        fatal?: string;
                    };

                    // Only the engine's own answers are JSON: a line a native library prints is not one of them.
                    try {
                        answer = JSON.parse(line) as typeof answer;
                    } catch {
                        continue;
                    }

                    if (answer.ready) {
                        resolve();
                    } else if (answer.fatal !== undefined) {
                        reject(new Error(answer.fatal));
                    } else if (answer.id !== undefined) {
                        const waiting = pending.get(answer.id);

                        pending.delete(answer.id);

                        if (answer.error !== undefined) {
                            waiting?.reject(new Error(answer.error));
                        } else {
                            waiting?.resolve({
                                final: answer.final ?? [],
                                partial: answer.partial ?? "",
                            });
                        }
                    }
                }
            });
            // The engine says nothing heard on stderr: only the runtime's own warnings, kept short for a failure.
            child.stderr.on("data", (chunk: Buffer) => {
                said = (said + chunk.toString("utf8")).slice(-500);
            });
            child.once("error", reject);
            child.once("exit", (code) => {
                reject(new Error(`The speech engine exited (${code ?? "signal"}): ${said.trim()}`));

                if (engine === child) {
                    quit();
                }
            });
        });
        ready.catch(() => {});

        return ready;
    }

    async function ask(request: {
        op: string;
        stream: string;
        pcm?: string;
        bias?: boolean;
    }): Promise<Heard> {
        await start();

        const child = engine;

        if (child === undefined || stop.signal.aborted) {
            throw new Error("The speech engine stopped.");
        }

        const id = ++next;

        return new Promise<Heard>((resolve, reject) => {
            pending.set(id, { resolve, reject });
            child.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
        });
    }

    // ─── Dictations ──────────────────────────────────────────────────────────

    /** Each dictation: who it is for, its queue of requests (one at a time, in order), and when it closes. */
    const streams = new Map<
        string,
        {
            user: string;
            queue: Promise<unknown>;
            waiting: number;
            timer: ReturnType<typeof setTimeout>;
        }
    >();

    const rest = () => {
        clearTimeout(idle);
        idle = streams.size === 0 ? setTimeout(quit, IDLE_MS) : undefined;
    };

    function close(id: string): Promise<Heard> {
        const stream = streams.get(id);

        if (stream === undefined) {
            return Promise.resolve({ final: [], partial: "" });
        }

        clearTimeout(stream.timer);
        streams.delete(id);
        rest();

        return stream.queue.then(() => ask({ op: "close", stream: id }));
    }

    web.onDispose(() => {
        stop.abort();
        clearTimeout(idle);

        for (const stream of streams.values()) {
            clearTimeout(stream.timer);
        }

        streams.clear();
        quit();
    });

    web.settings([
        {
            name: "termBias",
            label: "Recognise in-house terms",
            description:
                "Boosts a short list of names such as Pi Pocket, PiP, Pippen, Neon, agy, and Greptile while Hush decodes, so they come out spelled right. A change counts from the next dictation.",
            type: "boolean",
            default: true,
        },
    ]);

    // People who can type in a message box use the mic: the owner, and guests who can steer.
    web.client("hush", { access: "steer" });

    web.route("GET", "status", () => status(), { access: "steer" });

    web.route("POST", "setup", () => {
        if (status().state === "unavailable") {
            throw web.error(400, status().detail);
        }

        void setup();

        return status();
    });

    web.route("DELETE", "setup", () => {
        if (installing !== undefined) {
            throw web.error(409, "Setup is under way.");
        }

        quit();
        rmSync(home, { recursive: true, force: true });
        failure = undefined;
        changed();

        return status();
    });

    // A piece of a dictation: its audio since the last piece, and whether it ends. Answers what is heard so far.
    web.route(
        "POST",
        "listen",
        async ({ body, user }) => {
            const {
                stream: asked,
                pcm,
                end,
            } = body as { stream?: unknown; pcm?: unknown; end?: unknown };

            if (!installed()) {
                throw web.error(
                    409,
                    "Hush is not set up. The owner sets it up in Menu → Pocket Models.",
                );
            }

            if (pcm !== undefined && (typeof pcm !== "string" || pcm.length > MAX_PCM)) {
                throw web.error(400, "pcm is base64 audio, 4 seconds at most.");
            }

            let id = typeof asked === "string" ? asked : undefined;

            if (id !== undefined && streams.get(id)?.user !== user.id) {
                throw web.error(404, "That dictation has ended.");
            }

            if (id === undefined) {
                if (streams.size >= MAX_STREAMS) {
                    throw web.error(503, "Too many people dictate at once. Try again in a moment.");
                }

                id = randomUUID();

                const opened = ask({
                    op: "open",
                    stream: id,
                    bias: web.setting("termBias") !== false,
                });

                streams.set(id, {
                    user: user.id,
                    queue: opened,
                    waiting: 0,
                    timer: setTimeout(() => {}, 0),
                });
                rest();
            }

            const stream = streams.get(id)!;
            const current = id;

            // A browser sends one piece at a time: more than a few waiting is not dictation.
            if (stream.waiting >= MAX_WAITING) {
                throw web.error(429, "Send one piece of a dictation at a time.");
            }

            clearTimeout(stream.timer);
            stream.timer = setTimeout(() => void close(current).catch(() => {}), STREAM_IDLE_MS);

            const heard =
                typeof pcm === "string" && pcm !== ""
                    ? stream.queue.then(() => ask({ op: "audio", stream: current, pcm }))
                    : stream.queue.then(() => ({ final: [], partial: "" }));

            stream.queue = heard.catch(() => {});
            stream.waiting++;

            try {
                const answer = await heard;
                const last =
                    end === true ? await close(current) : { final: [], partial: answer.partial };

                return {
                    stream: current,
                    final: [...answer.final, ...last.final],
                    partial: last.partial,
                };
            } catch (error) {
                void close(current).catch(() => {});

                throw web.error(
                    503,
                    `The speech engine failed: ${error instanceof Error ? error.message : error}`,
                );
            } finally {
                stream.waiting--;
            }
        },
        { access: "steer" },
    );
}
