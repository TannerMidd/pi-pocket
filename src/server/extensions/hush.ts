/**
 * Hush: dictation recognised on this server, with no audio sent to anyone. The mic in the message box records in the
 * browser and streams to a local speech engine (sherpa-onnx with NVIDIA's Parakeet TDT model, on the CPU); Set up
 * installs the engine and downloads the model (about 640 MB), checked against fixed SHA-256 sums. Audio and words stay
 * in memory, and after setup it uses no network.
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
/** The model and the voice detector: each file pinned by its size and SHA-256. */
const MODEL = {
    name: "parakeet-tdt-0.6b-v3-int8",
    files: [
        {
            name: "encoder.int8.onnx",
            url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/ed5d745623472f97cfc2e6c2916ee248798fc5a8/encoder.int8.onnx",
            size: 652_282_294,
            sha256: "1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479",
        },
        {
            name: "decoder.int8.onnx",
            url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/ed5d745623472f97cfc2e6c2916ee248798fc5a8/decoder.int8.onnx",
            size: 11_845_274,
            sha256: "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5",
        },
        {
            name: "joiner.int8.onnx",
            url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/ed5d745623472f97cfc2e6c2916ee248798fc5a8/joiner.int8.onnx",
            size: 6_355_277,
            sha256: "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98",
        },
        {
            name: "tokens.txt",
            url: "https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/ed5d745623472f97cfc2e6c2916ee248798fc5a8/tokens.txt",
            size: 93_939,
            sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
        },
        {
            name: "silero_vad.onnx",
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx",
            size: 643_854,
            sha256: "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
        },
    ],
};
const MODEL_MB = Math.round(MODEL.files.reduce((sum, file) => sum + file.size, 0) / 1e6);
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

/** Download one file into `folder`, and check its size and SHA-256 as it comes. `got` hears each piece's size. */
async function download(
    file: (typeof MODEL.files)[number],
    folder: string,
    signal: AbortSignal,
    got: (bytes: number) => void,
) {
    const response = await fetch(file.url, { signal, redirect: "follow" });

    if (!response.ok || response.body === null) {
        throw new Error(`${file.name}: the download answered ${response.status}`);
    }

    const hash = createHash("sha256");
    let size = 0;
    const counted = Readable.fromWeb(response.body as never).on("data", (chunk: Buffer) => {
        size += chunk.length;
        hash.update(chunk);
        got(chunk.length);

        if (size > file.size) {
            counted.destroy(new Error(`${file.name} is larger than it should be`));
        }
    });

    await pipeline(counted, createWriteStream(join(folder, file.name), { mode: 0o600 }), {
        signal,
    });

    if (size !== file.size || hash.digest("hex") !== file.sha256) {
        throw new Error(`${file.name} does not match its checksum`);
    }
}

export default function createHush(host: PocketHost, web?: ExtensionWeb) {
    if (web === undefined || typeof host.dataDir !== "string") {
        return;
    }

    const home = join(host.dataDir, "models", "hush");
    const runtime = join(home, "runtime");
    const model = join(home, MODEL.name);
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
        engineInstalled() && MODEL.files.every((file) => existsSync(join(model, file.name)));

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

        return { state, detail, model: MODEL.name, sizeMb: MODEL_MB };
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

            if (!MODEL.files.every((file) => existsSync(join(model, file.name)))) {
                await staged(model, async (folder) => {
                    let done = 0;
                    let told = 0;

                    const tell = () => {
                        step = `Downloading the model: ${Math.round(done / 1e6)} of ${MODEL_MB} MB…`;
                        changed();
                    };

                    tell();

                    for (const file of MODEL.files) {
                        await download(file, folder, signal, (bytes) => {
                            done += bytes;

                            // A word to the tabs once a second is enough.
                            if (Date.now() - told > 1000) {
                                told = Date.now();
                                tell();
                            }
                        });
                    }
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
