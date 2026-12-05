/**
 * Hush: dictation recognised on this server, with no audio sent to anyone. The mic in the message box records in the
 * browser and streams to a local speech engine (ONNX Runtime with Useful Sensors' Moonshine Base int8 model and Silero
 * VAD, on the CPU); Set up reuses Pulse Nano's local ONNX runtime when present (or installs `onnxruntime-node`) and
 * downloads the model (about 74 MB) from the TannerMidd/hush-models release, each file checked against a pinned
 * manifest of SHA-256 sums. Audio and words stay in memory, and after setup it uses no network.
 */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionWeb, PocketHost } from "../host.ts";
import { ONNX_RUNTIME_NODE_VERSION, onnxPlatformUnsupportedReason } from "../onnx-runtime.ts";
import {
    buildModelStatus,
    createJsonLineEngine,
    DEFAULT_IDLE_MS,
    downloadModelBundle,
    hasOnnxRuntime,
    INSTALL_TIMEOUT_MS,
    installOnnxRuntime,
    readInstalledVersion,
    readModelManifest,
} from "./local-models/local-model.ts";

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
const MAX_FILE_BYTES = 512 * 1024 ** 2;
/** A dictation that sends nothing for this long is closed. */
const STREAM_IDLE_MS = 30_000;
const MAX_STREAMS = 8;
/** Pieces of one dictation that may wait for the engine at once. */
const MAX_WAITING = 4;
/** The most audio one request carries: 4 seconds of 16 kHz 16-bit mono, in base64. */
const MAX_PCM = 4 * Math.ceil((16_000 * 2 * 4) / 3);

type Heard = { final: string[]; partial: string };
type Pending = { resolve: (answer: Heard) => void; reject: (error: Error) => void };

export default function createHush(host: PocketHost, web?: ExtensionWeb) {
    if (web === undefined || typeof host.dataDir !== "string") {
        return;
    }

    const home = join(host.dataDir, "models", "hush");
    const ownRuntime = join(home, "runtime");
    const sharedRuntime = join(host.dataDir, "models", "pulse-nano-runtime");
    const model = join(home, MODEL_NAME);
    const base = (process.env.PI_POCKET_HUSH_URL?.trim() || DEFAULT_MODELS_URL).replace(/\/+$/, "");
    const unsupported = onnxPlatformUnsupportedReason("Hush");
    const stop = new AbortController();
    let failure: string | undefined;
    let installing: Promise<void> | undefined;
    let step = "";

    const activeRuntime = (): string | undefined =>
        hasOnnxRuntime(ownRuntime)
            ? ownRuntime
            : hasOnnxRuntime(sharedRuntime)
              ? sharedRuntime
              : undefined;
    // Accept either `vocab.json` (v0.3.1+) or legacy `tokenizer.json` (v0.3.0) so existing installs stay ready until updated.
    const modelInstalled = () =>
        MODEL_FILES.every((name) =>
            name === "vocab.json"
                ? existsSync(join(model, "vocab.json")) || existsSync(join(model, "tokenizer.json"))
                : existsSync(join(model, name)),
        );
    const installed = () => activeRuntime() !== undefined && modelInstalled();
    const isUpdateAvailable = (): boolean =>
        modelInstalled() && readInstalledVersion(model) !== PINNED_MANIFEST.version;

    const status = () =>
        buildModelStatus({
            unsupportedReason: unsupported,
            installing: installing !== undefined,
            step,
            ready: installed(),
            version: readInstalledVersion(model),
            latestVersion: PINNED_MANIFEST.version,
            failure,
            model: MODEL_NAME,
            sizeMb: MODEL_MB,
            modelLabel: "Moonshine Base model",
            readySentence: "Dictation runs on this server.",
            hasReusableRuntime: activeRuntime() !== undefined,
        });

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
                step = `Installing onnxruntime-node ${ONNX_RUNTIME_NODE_VERSION}…`;
                changed();
                await installOnnxRuntime({
                    target: ownRuntime,
                    feature: "Hush",
                    packageName: "pocket-hush-runtime",
                    signal,
                });
            }

            if (!modelInstalled() || isUpdateAvailable()) {
                step = "Reading the model's manifest…";
                changed();

                const manifest = await readModelManifest(base, signal, {
                    feature: "Hush",
                    files: MODEL_FILES,
                    maxFileBytes: MAX_FILE_BYTES,
                    pin: PINNED_MANIFEST,
                    defaultUrl: DEFAULT_MODELS_URL,
                });

                await downloadModelBundle({
                    base,
                    files: MODEL_FILES,
                    manifest,
                    target: model,
                    signal,
                    onProgress: (nextStep) => {
                        step = nextStep;
                        changed();
                    },
                });
                engine.quit();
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

    let next = 0;
    const pending = new Map<number, Pending>();
    let idle: ReturnType<typeof setTimeout> | undefined;

    const engine = createJsonLineEngine<void>({
        engineLabel: "The speech engine",
        offMessage: "Hush is off.",
        missingRuntimeMessage: "Hush's ONNX runtime is not installed.",
        stopSignal: stop.signal,
        scriptPath: join(import.meta.dirname, "hush", "engine.cjs"),
        runtimeDir: activeRuntime,
        args: [model, join(home, "cache")],
        onReady: () => undefined,
        onMessage: (message) => {
            const answer = message as Partial<Heard> & { id?: number; error?: string };

            if (answer.id === undefined) {
                return;
            }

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
        },
        onQuit: () => {
            for (const each of pending.values()) {
                each.reject(new Error("The speech engine stopped."));
            }

            pending.clear();
        },
    });

    async function ask(request: {
        op: string;
        stream: string;
        pcm?: string;
        bias?: boolean;
        beam?: boolean;
    }): Promise<Heard> {
        await engine.start();

        if (!engine.isRunning() || stop.signal.aborted) {
            throw new Error("The speech engine stopped.");
        }

        const id = ++next;

        return new Promise<Heard>((resolve, reject) => {
            pending.set(id, { resolve, reject });

            if (!engine.send({ id, ...request })) {
                pending.delete(id);
                reject(new Error("The speech engine stopped."));
            }
        });
    }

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
        idle = streams.size === 0 ? setTimeout(() => engine.quit(), DEFAULT_IDLE_MS) : undefined;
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
        engine.quit();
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
        {
            name: "finalBeam",
            label: "Weigh each phrase again when it ends",
            description:
                "When a phrase ends, Hush compares a few likely wordings of it and keeps the best, for fewer wrong words. Words still coming show as fast as before; each finished phrase takes about a quarter of a second longer. A change counts from the next dictation.",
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

        engine.quit();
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
                    beam: web.setting("finalBeam") !== false,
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
