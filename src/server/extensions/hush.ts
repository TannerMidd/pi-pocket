/**
 * Hush: dictation recognised on this server, with no audio sent to anyone. The mic in the message box records in the
 * browser and streams to a local speech engine (sherpa-onnx with NVIDIA's Parakeet TDT model, on the CPU); Set up
 * installs the engine and downloads the model (about 671 MB) from the TannerMidd/hush-models release, each file checked
 * against a pinned manifest of SHA-256 sums. Audio and words stay in memory, and after setup it uses no network.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
// Types only: at run time this module uses nothing of Pi Pocket's but the host and web, as a drop-in would.
import type { ExtensionWeb, PocketHost } from "../host.ts";

/** The engine's npm package, installed on demand with `--ignore-scripts`; it brings its own prebuilt binaries. */
const ENGINE = { name: "sherpa-onnx-node", version: "2.0.3" };
/** The model's folder in `<dataDir>/models/hush/`. */
const MODEL_NAME = "parakeet-tdt-0.6b-v3-int8";
/** The release that hosts `manifest.json` and the files it lists: PI_POCKET_HUSH_URL names a mirror. */
const DEFAULT_MODELS_URL = "https://github.com/TannerMidd/hush-models/releases/download/v0.1.0";
/** The default release's manifest, pinned: its host is a transport, not a trust root. */
const PINNED_MANIFEST = Object.freeze({
    version: "0.1.0",
    bytes: 847,
    sha256: "ef82c64d8bccab0a69c7dfa9e194515b1a5c91dba161204834fcd7aa26e7fd4d",
});
/** The files the engine loads: the manifest must list each. */
const MODEL_FILES = [
    "encoder.int8.onnx",
    "decoder.int8.onnx",
    "joiner.int8.onnx",
    "tokens.txt",
    "silero_vad.onnx",
];
/** About what the files weigh, for the sheet before the manifest is read. */
const MODEL_MB = 671;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 2 * 1024 ** 3;
/** Where sherpa-onnx has prebuilt binaries. */
const PLATFORMS = [
    "linux-x64",
    "linux-arm64",
    "darwin-x64",
    "darwin-arm64",
    "win32-x64",
    "win32-arm64",
];
const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** The engine stops after this long with nobody dictating, and gives its memory back. */
const IDLE_MS = 10 * 60_000;
/** A dictation that sends nothing for this long is closed. */
const STREAM_IDLE_MS = 30_000;
const MAX_STREAMS = 8;
/** Pieces of one dictation that may wait for the engine at once. */
const MAX_WAITING = 4;
/** The most audio one request carries: 4 seconds of 16 kHz 16-bit mono, in base64. */
const MAX_PCM = Math.ceil((16_000 * 2 * 4 * 4) / 3);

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
    return new Promise<void>((resolve, reject) => {
        const child = spawn(command, args, {
            cwd: options.cwd,
            shell: options.shell,
            env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: "false", NPM_CONFIG_FUND: "false" },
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

/** Read and check `manifest.json`: against the pin for the default release, and its entries' shape always. */
async function readManifest(base: string, signal: AbortSignal): Promise<Manifest> {
    const response = await fetch(`${base}/manifest.json`, { signal, redirect: "follow" });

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
    const response = await fetch(`${base}/${name}`, { signal, redirect: "follow" });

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

export default function createHush(host: PocketHost, web?: ExtensionWeb) {
    if (web === undefined || typeof host.dataDir !== "string") {
        return;
    }

    const home = join(host.dataDir, "models", "hush");
    const runtime = join(home, "runtime");
    const model = join(home, MODEL_NAME);
    const base = (process.env.PI_POCKET_HUSH_URL?.trim() || DEFAULT_MODELS_URL).replace(/\/+$/, "");
    const platform = `${process.platform}-${process.arch}`;
    const stop = new AbortController();
    let failure: string | undefined;
    let installing: Promise<void> | undefined;
    let step = "";

    // The engine's prebuilt binary for this machine, which npm picks from the package's optional dependencies.
    const binary = join(
        runtime,
        "node_modules",
        `sherpa-onnx-${process.platform === "win32" ? "win" : process.platform}-${process.arch}`,
        "sherpa-onnx.node",
    );
    const engineInstalled = () =>
        existsSync(join(runtime, "node_modules", ENGINE.name, "package.json")) &&
        existsSync(binary);
    const installed = () =>
        engineInstalled() && MODEL_FILES.every((name) => existsSync(join(model, name)));

    const status = (): { state: State; detail: string; model: string; sizeMb: number } => {
        const state: State = !PLATFORMS.includes(platform)
            ? "unavailable"
            : installing !== undefined
              ? "installing"
              : installed()
                ? "ready"
                : failure !== undefined
                  ? "failed"
                  : "missing";
        const detail = {
            unavailable: `The speech engine has no build for ${platform}.`,
            installing: step,
            ready: "Set up. Dictation runs on this server.",
            failed: `Setup failed: ${failure}`,
            missing: `Set up installs ${ENGINE.name} ${ENGINE.version} and downloads the model (about ${MODEL_MB} MB).`,
        }[state];

        return { state, detail, model: MODEL_NAME, sizeMb: MODEL_MB };
    };

    const changed = () => web.send("status", status());

    /** Into a folder beside `target`, then put in its place at once: a setup cut off leaves nothing half done. */
    async function staged(target: string, fill: (folder: string) => Promise<void>) {
        const staging = `${target}.staging-${process.pid}-${Date.now()}`;

        mkdirSync(staging, { recursive: true, mode: 0o700 });

        try {
            await fill(staging);
            rmSync(target, { recursive: true, force: true });
            renameSync(staging, target);
        } finally {
            rmSync(staging, { recursive: true, force: true });
        }
    }

    function setup(): Promise<void> {
        installing ??= (async () => {
            failure = undefined;
            mkdirSync(home, { recursive: true, mode: 0o700 });

            if (lstatSync(home).isSymbolicLink()) {
                throw new Error("the models folder is a symbolic link");
            }

            const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(INSTALL_TIMEOUT_MS)]);

            if (!engineInstalled()) {
                step = `Installing ${ENGINE.name} ${ENGINE.version}…`;
                changed();
                await staged(runtime, async (folder) => {
                    const { command, args, shell } = npm();

                    await writeFile(
                        join(folder, "package.json"),
                        JSON.stringify({ name: "pocket-hush", private: true }),
                    );
                    await run(
                        command,
                        [
                            ...args,
                            "install",
                            `${ENGINE.name}@${ENGINE.version}`,
                            "--save-exact",
                            "--ignore-scripts",
                            "--no-audit",
                            "--no-fund",
                        ],
                        { cwd: folder, shell },
                        signal,
                    );

                    if (!existsSync(binary.replace(runtime, folder))) {
                        throw new Error(`${ENGINE.name} has no prebuilt binary for ${platform}`);
                    }
                });
            }

            if (!MODEL_FILES.every((name) => existsSync(join(model, name)))) {
                step = "Reading the model's manifest…";
                changed();

                const manifest = await readManifest(base, signal);
                const total = MODEL_FILES.reduce(
                    (sum, name) => sum + manifest.files[name]!.bytes,
                    0,
                );

                await staged(model, async (folder) => {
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

        const child = spawn(
            process.execPath,
            [join(import.meta.dirname, "hush", "engine.cjs"), runtime, model],
            { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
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

    async function ask(request: { op: string; stream: string; pcm?: string }): Promise<Heard> {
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
                    "Hush is not set up. The owner sets it up in Menu → Extensions → Hush.",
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

                const opened = ask({ op: "open", stream: id });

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
