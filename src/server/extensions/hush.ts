/**
 * Hush: dictation recognised on this server, with no audio sent to anyone. The mic in the message box records in the
 * browser and streams to a local speech engine (ONNX Runtime with Silero VAD, on the CPU): the Lite tier runs Useful
 * Sensors' Moonshine Base int8 model (about 74 MB), the opt-in Accurate tier NVIDIA's Parakeet TDT 0.6B v2 at 4 bits
 * (about 344 MB, CC-BY-4.0), and the opt-in Multilingual tier NVIDIA's Parakeet TDT 0.6B v3 int8 for 25 European
 * languages (about 671 MB, CC-BY-4.0). Set up reuses Pulse Nano's local ONNX runtime when present (or installs
 * `onnxruntime-node`) and downloads the chosen tier's model from a TannerMidd/hush-models release, each file checked
 * against a pinned manifest of SHA-256 sums. Audio and words stay in memory, and after setup it uses no network.
 */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Host, Web, WebRequest } from "pi-pocket";
import {
    buildModelStatus,
    createJsonLineEngine,
    DEFAULT_IDLE_MS,
    downloadModelBundle,
    hasOnnxRuntime,
    INSTALL_TIMEOUT_MS,
    readInstalledVersion,
    readModelManifest,
} from "pi-pocket/api/local-models";
import {
    ONNX_RUNTIME_NODE_VERSION,
    onnxPlatformUnsupportedReason,
} from "pi-pocket/api/onnx-runtime";

type TierId = "lite" | "accurate" | "multilingual";

const MAX_FILE_BYTES = 512 * 1024 ** 2;
/** Parakeet TDT 0.6B v3's INT8 encoder is 652 MB, so Multilingual allows single model files up to 1 GiB. */
const MAX_MULTILINGUAL_FILE_BYTES = 1024 ** 3;

/**
 * Hush's models, one folder each in `<dataDir>/models/hush/`: `folder`, the release that hosts `manifest.json` and the
 * files it lists (`url`, or the mirror in the environment variable `urlEnv`), the default release's manifest pinned
 * (its host is a transport, not a trust root), the files the engine loads (the manifest must list each), the single-file
 * size bound (`maxFileBytes`), about what they weigh on disk and in memory while dictating, for the sheet before the
 * manifest is read, and how long a setup may take (Accurate is nearly five times Lite, and Multilingual nearly twice
 * Accurate).
 */
export const TIERS = {
    lite: {
        label: "Lite",
        folder: "moonshine-base-int8",
        url: "https://github.com/TannerMidd/hush-models/releases/download/v0.3.1",
        urlEnv: "PI_POCKET_HUSH_URL",
        pin: {
            version: "0.3.1",
            bytes: 801,
            sha256: "bdaac6846089565e5a730abb2e2d9378b20aa27ca44091bf2c61ba02d8a9a197",
        },
        files: [
            "encoder_model_quantized.onnx",
            "decoder_model_merged_quantized.onnx",
            "vocab.json",
            "silero_vad.onnx",
        ],
        maxFileBytes: MAX_FILE_BYTES,
        sizeMb: 74,
        ramMb: 250,
        setupMinutes: 10,
        engine: "Moonshine",
        modelLabel: "Moonshine Base model",
    },
    accurate: {
        label: "Accurate",
        folder: "parakeet-tdt-0.6b-v2-int4",
        url: "https://github.com/TannerMidd/hush-models/releases/download/accurate-v1.0.0",
        urlEnv: "PI_POCKET_HUSH_ACCURATE_URL",
        pin: {
            version: "1.0.0",
            bytes: 865,
            sha256: "5a91811958f10568b3ddc39df3f3ad4919bf18cf2ba4341d332b88c32fc179dd",
        },
        files: [
            "encoder-model.int4.onnx",
            "decoder_joint-model.int8.onnx",
            "vocab.txt",
            "silero_vad.onnx",
        ],
        maxFileBytes: MAX_FILE_BYTES,
        sizeMb: 344,
        ramMb: 700,
        setupMinutes: 30,
        engine: "Parakeet",
        modelLabel: "Parakeet TDT 0.6B v2 model",
    },
    multilingual: {
        label: "Multilingual",
        folder: "parakeet-tdt-0.6b-v3-int8",
        url: "https://github.com/TannerMidd/hush-models/releases/download/multilingual-v1.0.0",
        urlEnv: "PI_POCKET_HUSH_MULTILINGUAL_URL",
        pin: {
            version: "1.0.0",
            bytes: 821,
            sha256: "c0d2eefda48aec147939a2bb4b268de0481ac7031849250e5c0781e025d20130",
        },
        files: [
            "encoder-model.int8.onnx",
            "decoder_joint-model.int8.onnx",
            "vocab.txt",
            "silero_vad.onnx",
        ],
        maxFileBytes: MAX_MULTILINGUAL_FILE_BYTES,
        sizeMb: 671,
        // Measured peak RSS ~1.88 GB while dictating on the onnx-asr-v0.13 INT8 export; setupMinutes is estimated.
        ramMb: 1900,
        setupMinutes: 60,
        engine: "Parakeet v3",
        modelLabel: "Parakeet TDT 0.6B v3 model",
    },
} as const;
const TIER_IDS = Object.keys(TIERS) as TierId[];
/** A dictation that sends nothing for this long after its last piece settles is closed. */
const STREAM_IDLE_MS = 30_000;

function configuredStreamIdleMs(): number {
    const raw = process.env.HUSH_STREAM_IDLE_MS;

    if (raw !== undefined) {
        const parsed = Number.parseInt(raw, 10);

        if (Number.isInteger(parsed) && parsed >= 50) {
            return parsed;
        }
    }

    return STREAM_IDLE_MS;
}

const MAX_STREAMS = 8;
/** Pieces of one dictation that may wait for the engine at once. */
const MAX_WAITING = 4;
/** The most audio one request carries: 4 seconds of 16 kHz 16-bit mono, in base64. */
const MAX_PCM = 4 * Math.ceil((16_000 * 2 * 4) / 3);

type Heard = { final: string[]; partial: string };
type Pending = { resolve: (answer: Heard) => void; reject: (error: Error) => void };

export default function createHush(host: Host, web?: Web) {
    if (web === undefined || typeof host.dataDir !== "string") {
        return;
    }

    const home = join(host.dataDir, "models", "hush");
    const ownRuntime = join(home, "runtime");
    const sharedRuntime = join(host.dataDir, "models", "pulse-nano-runtime");
    const unsupported = onnxPlatformUnsupportedReason("Hush");
    const stop = new AbortController();
    let failure: string | undefined;
    let installing: Promise<void> | undefined;
    /** The tier that sets up now, or whose setup failed last: a status of another tier shows neither. */
    let installingTier: TierId | undefined;
    let failedTier: TierId | undefined;
    let step = "";

    /** The tier the owner chose (the `tier` setting), and its model's folder and release. */
    const chosen = (): TierId => {
        const value = web.setting("tier");

        return typeof value === "string" && Object.hasOwn(TIERS, value)
            ? (value as TierId)
            : "lite";
    };

    const modelDir = (tier: TierId) => join(home, TIERS[tier].folder);
    const baseUrl = (tier: TierId) =>
        (process.env[TIERS[tier].urlEnv]?.trim() || TIERS[tier].url).replace(/\/+$/, "");

    const activeRuntime = (): string | undefined =>
        hasOnnxRuntime(ownRuntime)
            ? ownRuntime
            : hasOnnxRuntime(sharedRuntime)
              ? sharedRuntime
              : undefined;
    // Accept either `vocab.json` (v0.3.1+) or legacy `tokenizer.json` (v0.3.0) so existing installs stay ready until updated.
    const modelInstalled = (tier: TierId = chosen()) =>
        TIERS[tier].files.every((name) =>
            name === "vocab.json"
                ? existsSync(join(modelDir(tier), "vocab.json")) ||
                  existsSync(join(modelDir(tier), "tokenizer.json"))
                : existsSync(join(modelDir(tier), name)),
        );
    const installed = () => activeRuntime() !== undefined && modelInstalled();
    const isUpdateAvailable = (tier: TierId = chosen()): boolean =>
        modelInstalled(tier) && readInstalledVersion(modelDir(tier)) !== TIERS[tier].pin.version;

    const status = () => {
        const tier = chosen();
        const { pin, folder, sizeMb, modelLabel } = TIERS[tier];

        return {
            ...buildModelStatus({
                unsupportedReason: unsupported,
                installing: installing !== undefined && installingTier === tier,
                step,
                ready: installed(),
                version: readInstalledVersion(modelDir(tier)),
                latestVersion: pin.version,
                failure: failedTier === tier ? failure : undefined,
                model: folder,
                sizeMb,
                modelLabel,
                readySentence: "Dictation runs on this server.",
                hasReusableRuntime: activeRuntime() !== undefined,
            }),
            tier,
            tiers: TIER_IDS.map((id) => ({
                id,
                label: TIERS[id].label,
                engine: TIERS[id].engine,
                sizeMb: TIERS[id].sizeMb,
                ramMb: TIERS[id].ramMb,
                installed: modelInstalled(id),
            })),
        };
    };

    const changed = () => web.send("status", status());

    /** `request` is the owner's tap on Set up: only that installs a runtime. Without one, a model alone downloads. */
    function setup(request?: WebRequest): Promise<void> {
        const tier = chosen();

        if (installing !== undefined) {
            return installing;
        }

        installingTier = tier;
        installing = (async () => {
            const model = modelDir(tier);
            const base = baseUrl(tier);
            const { files, maxFileBytes, pin, url, setupMinutes } = TIERS[tier];

            failure = undefined;
            mkdirSync(home, { recursive: true, mode: 0o700 });

            if (lstatSync(home).isSymbolicLink()) {
                throw new Error("the models folder is a symbolic link");
            }

            const signal = AbortSignal.any([
                stop.signal,
                AbortSignal.timeout(Math.max(INSTALL_TIMEOUT_MS, setupMinutes * 60_000)),
            ]);

            if (activeRuntime() === undefined) {
                if (request === undefined) {
                    throw new Error("the ONNX runtime is missing: tap Set up");
                }

                step = `Installing onnxruntime-node ${ONNX_RUNTIME_NODE_VERSION}…`;
                changed();
                await host.installOnnxRuntime(request, { name: "hush", feature: "Hush", signal });
            }

            if (!modelInstalled(tier) || isUpdateAvailable(tier)) {
                step = "Reading the model's manifest…";
                changed();

                const manifest = await readModelManifest(base, signal, {
                    feature: "Hush",
                    files,
                    maxFileBytes,
                    pin,
                    defaultUrl: url,
                });

                await downloadModelBundle({
                    base,
                    files,
                    manifest,
                    target: model,
                    signal,
                    onProgress: (nextStep) => {
                        step = nextStep;
                        changed();
                    },
                });
            }

            // An engine on the model just replaced starts again on it, once no dictation needs the one it runs.
            stale ||= engine.isRunning() && engineArgs[0] === model;
            swapWhenIdle();
        })()
            .catch((error: unknown) => {
                failure = error instanceof Error ? error.message : String(error);
                failedTier = tier;
            })
            .finally(() => {
                installing = undefined;
                installingTier = undefined;

                // The owner chose another tier while this one set up: set that one up too.
                if (failure === undefined && chosen() !== tier && !modelInstalled()) {
                    void setup();
                } else {
                    changed();
                }
            });

        return installing;
    }

    /**
     * The engine runs the model it started on (`engineArgs[0]`, set as it starts). When the owner chooses another tier,
     * or an update replaces the model (`stale`), it stops once no dictation is open, closing, or answering, and the next
     * dictation starts it on the chosen tier's model.
     */
    const engineArgs = [modelDir("lite"), join(home, "cache")];
    let stale = false;
    let closing = 0;

    function swapWhenIdle(): void {
        if (
            engine.isRunning() &&
            (stale || engineArgs[0] !== modelDir(chosen())) &&
            streams.size === 0 &&
            closing === 0 &&
            pending.size === 0
        ) {
            stale = false;
            engine.quit();
        }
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
        args: engineArgs,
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
        if (!engine.isRunning()) {
            engineArgs[0] = modelDir(chosen());
            stale = false;
        }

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
            timer: ReturnType<typeof setTimeout> | undefined;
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
        stream.timer = undefined;
        streams.delete(id);
        closing++;
        rest();

        const closed = stream.queue.then(() => ask({ op: "close", stream: id }));

        void closed
            .finally(() => {
                closing--;
                swapWhenIdle();
            })
            .catch(() => {});

        return closed;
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
            name: "tier",
            label: "Model",
            description:
                "Accurate makes fewer mistakes in English (especially in noise); Multilingual supports 25 European languages using more disk and RAM. Switching downloads the model if missing.",
            type: "choice",
            default: "lite",
            choices: TIER_IDS.map((id) => ({
                value: id,
                label: `${TIERS[id].label}: ${TIERS[id].engine}, about ${TIERS[id].sizeMb} MB, about ${TIERS[id].ramMb} MB of memory`,
            })),
        },
        {
            name: "termBias",
            label: "Recognise in-house terms",
            description:
                "Boosts English terms like Pi Pocket, PiP, Pippen, Neon, and agy on Lite and Accurate. Applies on the next dictation.",
            type: "boolean",
            default: true,
        },
        {
            name: "finalBeam",
            label: "Weigh each phrase again when it ends",
            description:
                "Improves final accuracy with ~0.3 s extra delay per phrase. Applies on the next dictation.",
            type: "boolean",
            default: true,
        },
    ]);

    // A new tier: the engine moves to it, and when Hush was set up before, its model downloads if it is missing.
    let tierNow = chosen();

    web.onSettings(() => {
        const tier = chosen();

        if (tier === tierNow) {
            return;
        }

        tierNow = tier;
        failure = undefined;
        swapWhenIdle();

        // Hush was set up before when a tier's model is on disk (a runtime alone may be Pulse Nano's).
        if (
            TIER_IDS.some((id) => modelInstalled(id)) &&
            !modelInstalled(tier) &&
            activeRuntime() !== undefined &&
            unsupported === undefined
        ) {
            void setup();
        }

        changed();
    });

    // People who can type in a message box use the mic: the owner, and guests who can steer.
    web.client("hush", { access: "steer" });

    web.route("GET", "status", () => status(), { access: "steer" });

    web.route("POST", "setup", (request) => {
        if (status().state === "unavailable") {
            throw web.error(400, status().detail);
        }

        void setup(request);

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

            // A dictation already open goes on while the owner switches to a tier that is still downloading.
            if (!installed() && !(typeof asked === "string" && streams.has(asked))) {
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
                    timer: undefined,
                });
                rest();
            }

            const stream = streams.get(id)!;
            const current = id;

            // A browser sends one piece at a time: more than a few waiting is not dictation.
            if (stream.waiting >= MAX_WAITING) {
                throw web.error(429, "Send one piece of a dictation at a time.");
            }

            // Do not count down idle time while work for this stream is in flight (e.g. cold cache startup).
            clearTimeout(stream.timer);
            stream.timer = undefined;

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

                if (stream.waiting === 0 && streams.get(current) === stream) {
                    stream.timer = setTimeout(
                        () => void close(current).catch(() => {}),
                        configuredStreamIdleMs(),
                    );
                }
            }
        },
        { access: "steer" },
    );
}
