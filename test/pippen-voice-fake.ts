// A stand-in for Pippen voice's ONNX runtime (`onnxruntime-node`) and model files, for offline tests. Its fake
// sessions implement the exact tensor shapes and streaming cadence of `engine.cjs`: 1,920 samples per frame at 24 kHz
// (80 ms/frame) of a continuous 440 Hz sine wave, with optional per-step delay (`PIPPEN_FAKE_STEP_MS`) and frame count
// (`PIPPEN_FAKE_FRAMES`) for deterministic streaming and abort tests.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MODEL_FILES, PINNED_MANIFEST } from "../src/server/extensions/pippen-voice.ts";

const FAKE_ORT = `
const { readFileSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");

class Tensor {
    constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
    }
    dispose() {}
}

function readFakeConfig(modelDir) {
    try {
        return JSON.parse(readFileSync(join(modelDir, "fake-config.json"), "utf8"));
    } catch {
        return {};
    }
}

class InferenceSession {
    static async create(modelPath) {
        const name = basename(modelPath);
        const modelDir = dirname(modelPath);

        if (name === "text_conditioner_fp16.onnx") {
            return {
                async run({ token_ids }) {
                    const len = token_ids.dims[1];
                    return {
                        embeddings: new Tensor("float32", new Float32Array(len * 4), [1, len, 4]),
                    };
                },
            };
        }

        if (name === "lm_main_fp16.onnx") {
            return {
                async run({ sequence, state_0 }) {
                    const cfg = readFakeConfig(modelDir);

                    const stepMs =
                        typeof cfg.stepMs === "number"
                            ? cfg.stepMs
                            : Number.parseInt(process.env.PIPPEN_FAKE_STEP_MS ?? "0", 10);
                    const totalFrames =
                        typeof cfg.frames === "number"
                            ? cfg.frames
                            : Number.parseInt(process.env.PIPPEN_FAKE_FRAMES ?? "14", 10);

                    // Prefill / text conditioning pass (sequence has 0 frames).
                    if (sequence.dims[1] === 0) {
                        return {
                            conditioning: new Tensor("float32", new Float32Array(4), [1, 4]),
                            eos_logit: new Tensor("float32", Float32Array.from([-5]), [1, 1]),
                            out_state_0: new Tensor("float32", Float32Array.from([0]), [1]),
                        };
                    }

                    // An engine that stops reading its requests mid-speech, and stays alive for 5 s: the server's next
                    // write to it fails.
                    if (cfg.closeStdin === true && !process.stdin.destroyed) {
                        process.stdin.destroy();
                        require("node:fs").closeSync(0);
                        setTimeout(() => process.exit(0), 5_000);
                    }

                    if (stepMs > 0) {
                        await new Promise((resolve) => setTimeout(resolve, stepMs));
                    }

                    const step = state_0.data[0];
                    const nextStep = step + 1;
                    const eos = nextStep >= Math.max(3, totalFrames - 2) ? 5.0 : -5.0;

                    return {
                        conditioning: new Tensor("float32", new Float32Array(4), [1, 4]),
                        eos_logit: new Tensor("float32", Float32Array.from([eos]), [1, 1]),
                        out_state_0: new Tensor("float32", Float32Array.from([nextStep]), [1]),
                    };
                },
            };
        }

        if (name === "lm_flow_fp16.onnx") {
            return {
                async run() {
                    return {
                        latent: new Tensor("float32", new Float32Array(4), [1, 4]),
                    };
                },
            };
        }

        return {
            async run({ latent, state_0 }) {
                const frames = latent.dims[1];
                const sampleCount = frames * 1920;
                const audio = new Float32Array(sampleCount);
                const startSample = state_0.data[0];

                for (let i = 0; i < sampleCount; i++) {
                    audio[i] = 0.35 * Math.sin((2 * Math.PI * 440 * (startSample + i)) / 24000);
                }

                return {
                    audio: new Tensor("float32", audio, [1, 1, sampleCount]),
                    out_state_0: new Tensor("float32", Float32Array.from([startSample + sampleCount]), [1]),
                };
            },
        };
    }
}

module.exports = { Tensor, InferenceSession };
`;

const FAKE_BUNDLE = {
    d_model: 4,
    ldim: 4,
    sample_rate: 24_000,
    default_temperature: 0.7,
    default_eos_threshold: 0.0,
    bos_before_voice_file: "bos_before_voice.f32",
    voice_prompt_file: "pippen_prompt_5s.f32",
    tokenizer: {
        vocab: "vocab.json",
        scores: "token_scores.json",
    },
    lm_states: [{ index: 0, dtype: "float32", shape: [1] }],
    dec_states: [{ index: 0, dtype: "float32", shape: [1] }],
};

function makeFakeVocab(): { vocab: Record<string, number>; scores: Record<string, number> } {
    const pieces = [
        "<unk>",
        "\u2581",
        ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,!?'-\"".split(""),
    ];
    const vocab: Record<string, number> = {};
    const scores: Record<string, number> = {};

    pieces.forEach((piece, index) => {
        vocab[piece] = index;
        scores[piece] = -1.0;
    });

    return { vocab, scores };
}

/** Put a stand-in `onnxruntime-node` package in `runtimeDir`. */
export function fakeRuntime(runtimeDir: string): void {
    const ortDir = join(runtimeDir, "node_modules", "onnxruntime-node");

    mkdirSync(ortDir, { recursive: true });
    writeFileSync(join(runtimeDir, "package.json"), "{}");
    writeFileSync(
        join(ortDir, "package.json"),
        '{"name":"onnxruntime-node","version":"0.0.0-fake","main":"index.js"}',
    );
    writeFileSync(join(ortDir, "index.js"), FAKE_ORT);
}

/** Build the 9 fake model files as a Buffer map (for both disk installs and mock HTTP release servers). */
export function fakeReleaseBuffers(
    version: string = PINNED_MANIFEST.version,
): Record<string, Buffer> {
    const { vocab, scores } = makeFakeVocab();
    const release: Record<string, Buffer> = {
        "text_conditioner_fp16.onnx": Buffer.from("fake text_conditioner"),
        "lm_main_fp16.onnx": Buffer.from("fake lm_main"),
        "lm_flow_fp16.onnx": Buffer.from("fake lm_flow"),
        "mimi_decoder_fp16.onnx": Buffer.from("fake mimi_decoder"),
        "bos_before_voice.f32": Buffer.from(new Float32Array(4).buffer),
        "pippen_prompt_5s.f32": Buffer.from(new Float32Array(8).buffer),
        "vocab.json": Buffer.from(JSON.stringify(vocab)),
        "token_scores.json": Buffer.from(JSON.stringify(scores)),
        "bundle.json": Buffer.from(JSON.stringify(FAKE_BUNDLE)),
    };

    const files = Object.fromEntries(
        MODEL_FILES.map((name) => [
            name,
            {
                bytes: release[name]!.length,
                sha256: createHash("sha256").update(release[name]!).digest("hex"),
            },
        ]),
    );

    release["manifest.json"] = Buffer.from(
        `${JSON.stringify(
            {
                schemaVersion: 1,
                name: "pippen-voice",
                version,
                model: "pocket-tts-18m-drifting-fp16",
                sampleRate: 24_000,
                files,
            },
            null,
            2,
        )}\n`,
    );

    return release;
}

/** Put the stand-in runtime and (optionally) model where Pippen voice's setup puts them. */
export function fakeEngine(
    pippenDir: string,
    {
        model: withModel = true,
        version = PINNED_MANIFEST.version,
    }: { model?: boolean; version?: string } = {},
): void {
    fakeRuntime(join(pippenDir, "runtime"));

    if (!withModel) {
        return;
    }

    const modelDir = join(pippenDir, PINNED_MANIFEST.version);
    const buffers = fakeReleaseBuffers(version);

    mkdirSync(modelDir, { recursive: true });

    for (const [name, buf] of Object.entries(buffers)) {
        writeFileSync(join(modelDir, name), buf);
    }
}

/**
 * Update the fake engine's live per-step delay and frame count without restarting the child process. With
 * `closeStdin`, the engine closes its end of the request pipe at its next step.
 */
export function setFakeConfig(
    pippenDir: string,
    config: { stepMs?: number; frames?: number; closeStdin?: boolean },
): void {
    writeFileSync(
        join(pippenDir, PINNED_MANIFEST.version, "fake-config.json"),
        JSON.stringify(config),
    );
}
