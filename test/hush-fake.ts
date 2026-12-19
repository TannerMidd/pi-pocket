// A stand-in for Hush's ONNX runtime (`onnxruntime-node`) and model files, for tests: nothing to download. Its Silero
// VAD stand-in scores any frame with a sample louder than 0.02 as speech, and its Moonshine encoder/decoder stand-in
// emits "zyzzyva" (two tokens) for each second of loud audio it got (or, with HUSH_FAKE_BEAM, a phrase where greedy
// decoding and beam search differ) — in either the slim v0.3.1 graph shape (encoder emits `encoder_kv.*`) or the
// legacy v0.3.0 merged shape (`last_hidden_state` + `use_cache_branch`). A session made with `optimizedModelFilePath`
// writes that file, as the real runtime does.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FAKE_ORT = `
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");

class Tensor {
    constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
    }
    dispose() {}
}

function isSlimModel(modelPath) {
    try {
        const manifest = JSON.parse(readFileSync(join(dirname(modelPath), "manifest.json"), "utf8"));

        return manifest.slimGraph === true;
    } catch {
        return false;
    }
}

/**
 * The decoder's logits after \`emitted\` tokens for \`words\` words, the last one \`last\`: "▁zyzz" then "yva" for each
 * word, then the end. With HUSH_FAKE_TERM set, the term "Neon" ("▁Ne" 2448, "on" 265) is close behind: "▁Ne" 1 below
 * the best at each word's start, and "on" after "▁Ne": 0.5 below for "near", 2 below for "far", 3 for "stops".
 */
function fakeLogits(emitted, words, last) {
    if (process.env.HUSH_FAKE_BEAM) {
        return beamLogits(emitted, last);
    }

    const mode = process.env.HUSH_FAKE_TERM;
    const logits = new Float32Array(mode ? 30000 : 32);
    const next = emitted < 2 * words ? 10 + (emitted % 2) : 2;

    logits[next] = 10;

    if (mode && next === 10) {
        logits[2448] = 9;
    } else if (mode && next === 11 && last === 2448) {
        logits[265] = mode === "near" ? 9.5 : mode === "far" ? 8 : 7;
    }

    return logits;
}

/**
 * With HUSH_FAKE_BEAM set, whatever the audio: "▁zyzz" is the best first token and "b" close behind, but "yva" after
 * "▁zyzz" is barely ahead of 31 other tokens, while the end after "b" is sure. Greedy decoding says "zyzzyva", and a
 * beam search that weighs the whole phrase says "b". With HUSH_FAKE_BEAM=empty, the end is the best first token and
 * "b" then a sure end close behind: greedy decoding hears nothing, and so must the beam.
 */
function beamLogits(emitted, last) {
    const logits = new Float32Array(32);

    if (process.env.HUSH_FAKE_BEAM === "empty") {
        // The end first, and "b" just behind it, then a sure end.
        logits[2] = 10;
        logits[6] = emitted === 0 ? 9.9 : 0;

        return logits;
    }

    if (emitted === 0) {
        logits[10] = 10;
        logits[6] = 9.5;
    } else if (last === 10) {
        logits.fill(4.9);
        logits[11] = 5;
    } else {
        logits[2] = 10;
    }

    return logits;
}

/** The Parakeet TDT stand-in's pieces (\`vocab.txt\`): "▁zyzz" and "yva" make one word; "Neon" is "▁N", "e", "on". */
const TDT_PIECES = ["<unk>", "▁zyzz", "yva", "▁N", "e", "o", "n", "on", "▁", "N", "<blk>"];
const TDT_BLANK = TDT_PIECES.length - 1;
/** Encoder frames a second, after the encoder's 8-fold subsampling of 100 mel frames a second. */
const TDT_FRAMES = 12;

/**
 * The Parakeet TDT encoder stand-in: one frame per 8 mel frames, each frame's one number 1 where a word starts (once a
 * second of audio, rounded), else 0.
 */
function fakeTdtEncoder() {
    return {
        inputNames: ["audio_signal", "length"],
        outputNames: ["outputs", "encoded_lengths"],
        async run({ audio_signal, length }) {
            if (audio_signal.dims.length !== 3 || audio_signal.dims[1] !== 128) {
                throw new Error("the encoder takes 128 mel bands");
            }

            const valid = Number(length.data[0]);
            const steps = Math.max(1, Math.floor(valid / 8));
            const words = Math.round(valid / 100);
            const data = new Float32Array(steps);

            for (let w = 0; w < words && w * TDT_FRAMES < steps; w++) {
                data[w * TDT_FRAMES] = 1;
            }

            return {
                outputs: new Tensor("float32", data, [1, 1, steps]),
                encoded_lengths: new Tensor("int64", BigInt64Array.from([BigInt(steps)]), [1]),
            };
        },
    };
}

/**
 * The Parakeet TDT decoder-and-joint stand-in, batched: at a word's frame it emits "▁zyzz" (staying there), then
 * "yva" (moving on); elsewhere a blank. With HUSH_FAKE_TERM set, "▁N" is close behind "▁zyzz" (0.5 below for
 * "near", 3 below for "far"), and after it "e", then "on", come first.
 */
function fakeTdtDecoder() {
    const hidden = 4;

    return {
        inputNames: ["encoder_outputs", "targets", "target_length", "input_states_1", "input_states_2"],
        inputMetadata: [{ name: "input_states_1", shape: [2, "batch", hidden] }],
        outputNames: ["outputs", "prednet_lengths", "output_states_1", "output_states_2"],
        async run(feeds) {
            const n = feeds.targets.dims[0];
            const width = TDT_PIECES.length + 5;
            const logits = new Float32Array(n * width);
            const mode = process.env.HUSH_FAKE_TERM;

            for (let b = 0; b < n; b++) {
                const row = b * width;
                const word = feeds.encoder_outputs.data[b] > 0.5;
                const last = feeds.targets.data[b];
                let token = TDT_BLANK;
                let stay = false;

                if (word && (last === TDT_BLANK || last === 2 || last === 7)) {
                    token = 1;
                    stay = true;

                    if (mode) {
                        logits[row + 3] = mode === "near" ? 9.5 : 7;
                    }
                } else if (word && last === 1) {
                    token = 2;
                } else if (word && last === 3) {
                    token = 4;
                    stay = true;
                } else if (word && last === 4) {
                    token = 7;
                }

                logits[row + token] = 10;
                logits[row + TDT_PIECES.length + (stay ? 0 : 1)] = 10;
            }

            const states = () => new Tensor("float32", new Float32Array(2 * n * hidden), [2, n, hidden]);

            return {
                outputs: new Tensor("float32", logits, [n, 1, 1, width]),
                prednet_lengths: new Tensor("int32", new Int32Array(n).fill(1), [n]),
                output_states_1: states(),
                output_states_2: states(),
            };
        },
    };
}

class InferenceSession {
    static async create(modelPath, options = {}) {
        const name = basename(modelPath);
        const startDelay = Number(process.env.HUSH_FAKE_START_DELAY_MS) || 0;

        if (startDelay > 0 && name.startsWith("silero_vad.")) {
            await new Promise((resolve) => setTimeout(resolve, startDelay));
        }

        if (existsSync(modelPath) && readFileSync(modelPath, "utf8") === "damaged") {
            throw new Error("damaged model file");
        }

        if (options.optimizedModelFilePath) {
            writeFileSync(options.optimizedModelFilePath, \`optimized \${name}\`);
        }

        const session = InferenceSession.make(name, isSlimModel(modelPath));

        session.release = async () => {};

        return session;
    }

    static make(name, slim) {
        if (name.startsWith("silero_vad.")) {
            return {
                inputNames: ["x", "h", "c"],
                outputNames: ["prob", "new_h", "new_c"],
                async run({ x, h, c }) {
                    let loud = false;
                    for (let i = 0; i < x.data.length; i++) {
                        if (Math.abs(x.data[i]) > 0.02) {
                            loud = true;
                            break;
                        }
                    }
                    return {
                        prob: new Tensor("float32", Float32Array.from([loud ? 0.9 : 0.0]), [1, 1]),
                        new_h: h,
                        new_c: c,
                    };
                },
            };
        }

        if (name.startsWith("encoder-model.")) {
            return fakeTdtEncoder();
        }

        if (name.startsWith("decoder_joint-model.")) {
            return fakeTdtDecoder();
        }

        if (name.startsWith("encoder_model_quantized.")) {
            return {
                inputNames: ["input_values"],
                outputNames: slim ? ["encoder_kv.0.key", "encoder_kv.0.value"] : ["last_hidden_state"],
                async run({ input_values }) {
                    let loud = 0;
                    for (let i = 0; i < input_values.data.length; i++) {
                        if (Math.abs(input_values.data[i]) > 0.02) {
                            loud++;
                        }
                    }
                    const words = Math.round(loud / 16000);
                    if (slim) {
                        return {
                            "encoder_kv.0.key": new Tensor("float32", Float32Array.from([words]), [1, 1, 1, 1]),
                            "encoder_kv.0.value": new Tensor("float32", Float32Array.from([words]), [1, 1, 1, 1]),
                        };
                    }
                    return {
                        last_hidden_state: new Tensor("float32", Float32Array.from([words]), [1, 1, 1]),
                    };
                },
            };
        }

        if (slim) {
            return {
                inputNames: [
                    "input_ids",
                    "past_key_values.0.decoder.key",
                    "past_key_values.0.decoder.value",
                    "past_key_values.0.encoder.key",
                    "past_key_values.0.encoder.value",
                ],
                inputMetadata: [
                    { name: "past_key_values.0.decoder.key", shape: ["batch", 1, "past", 1] },
                ],
                outputNames: ["logits", "present.0.decoder.key", "present.0.decoder.value"],
                async run(feeds) {
                    if ("use_cache_branch" in feeds || "encoder_hidden_states" in feeds) {
                        throw new Error("slim decoder does not take use_cache_branch or encoder_hidden_states");
                    }
                    const words = Math.round(feeds["past_key_values.0.encoder.key"].data[0]);
                    const emitted = feeds["past_key_values.0.decoder.key"].dims[2];
                    const logits = fakeLogits(emitted, words, Number(feeds.input_ids.data[0]));
                    const decKv = () => new Tensor("float32", new Float32Array(emitted + 1), [1, 1, emitted + 1, 1]);
                    return {
                        logits: new Tensor("float32", logits, [1, 1, logits.length]),
                        "present.0.decoder.key": decKv(),
                        "present.0.decoder.value": decKv(),
                    };
                },
            };
        }

        return {
            inputNames: [
                "input_ids",
                "encoder_hidden_states",
                "past_key_values.0.decoder.key",
                "past_key_values.0.decoder.value",
                "past_key_values.0.encoder.key",
                "past_key_values.0.encoder.value",
                "use_cache_branch",
            ],
            inputMetadata: [
                { name: "past_key_values.0.decoder.key", shape: ["batch", 1, "past", 1] },
            ],
            outputNames: [
                "logits",
                "present.0.decoder.key",
                "present.0.decoder.value",
                "present.0.encoder.key",
                "present.0.encoder.value",
            ],
            // The first step reads the encoder's output; the later ones, the encoder keys of the first step.
            async run(feeds, fetches) {
                const words = Math.round(
                    feeds.use_cache_branch.data[0]
                        ? feeds["past_key_values.0.encoder.key"].data[0]
                        : feeds.encoder_hidden_states.data[0],
                );
                const emitted = feeds["past_key_values.0.decoder.key"].dims[2];
                const logits = fakeLogits(emitted, words, Number(feeds.input_ids.data[0]));
                const decKv = () => new Tensor("float32", new Float32Array(emitted + 1), [1, 1, emitted + 1, 1]);
                const encKv = () => new Tensor("float32", Float32Array.from([words]), [1, 1, 1, 1]);
                const out = {
                    logits: new Tensor("float32", logits, [1, 1, logits.length]),
                    "present.0.decoder.key": decKv(),
                    "present.0.decoder.value": decKv(),
                    "present.0.encoder.key": encKv(),
                    "present.0.encoder.value": encKv(),
                };
                return fetches ? Object.fromEntries(fetches.map((name) => [name, out[name]])) : out;
            },
        };
    }
}

module.exports = { Tensor, InferenceSession, TDT_PIECES };
`;

/** The Parakeet TDT stand-in's \`vocab.txt\` (see \`TDT_PIECES\` in the stand-in runtime). */
export const FAKE_TDT_VOCAB = `${[
    "<unk>",
    "▁zyzz",
    "yva",
    "▁N",
    "e",
    "o",
    "n",
    "on",
    "▁",
    "N",
    "<blk>",
]
    .map((piece, id) => `${piece} ${id}`)
    .join("\n")}\n`;

const FAKE_PIECES = [
    "<unk>",
    "<s>",
    "</s>",
    "<0x00>",
    "<0x01>",
    "a",
    "b",
    "c",
    "d",
    "e",
    "▁zyzz",
    "yva",
];

/**
 * The pieces of the stand-in vocabulary: with `terms`, as many as the real one's first 30,000, so that the term
 * "Neon" of `terms.json` decodes ("▁Ne" is 2448, "on" 265) and the engine's term bias holds it.
 */
function fakePieces(terms: boolean): string[] {
    if (!terms) {
        return FAKE_PIECES;
    }

    const pieces = Array.from({ length: 30_000 }, (_, id) => FAKE_PIECES[id] ?? `▁w${id}`);

    pieces[2448] = "▁Ne";
    pieces[265] = "on";

    return pieces;
}

/** Slim v0.3.1 `vocab.json`, cut down: "▁zyzz" and "yva" make one word. */
const fakeVocabJson = (terms: boolean) =>
    JSON.stringify({ version: 1, byteStart: 3, specialIds: [0, 1, 2], pieces: fakePieces(terms) });

/** Legacy v0.3.0 `tokenizer.json`, cut down: "▁zyzz" and "yva" make one word. */
const fakeTokenizerJson = (terms: boolean) =>
    JSON.stringify({
        added_tokens: [0, 1, 2].map((id) => ({ id, special: true })),
        decoder: {
            type: "Sequence",
            decoders: [
                { type: "Replace", pattern: { String: "▁" }, content: " " },
                { type: "ByteFallback" },
                { type: "Fuse" },
                { type: "Strip", content: " ", start: 1, stop: 0 },
            ],
        },
        model: {
            type: "BPE",
            vocab: Object.fromEntries(fakePieces(terms).map((piece, id) => [piece, id])),
        },
    });

/** Put the stand-in ONNX runtime package in `runtimeDir` (`<hush>/runtime` or `<models>/pulse-nano-runtime`). */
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

/**
 * Put the stand-in where Hush's setup would put the real ones, in `hush` (`<dataDir>/models/hush`): with `terms`, a
 * vocabulary that holds the term "Neon" (see `fakePieces`).
 */
export function fakeEngine(
    hush: string,
    { model: withModel = true, legacy = false, terms = false } = {},
): void {
    const model = join(hush, "moonshine-base-int8");

    fakeRuntime(join(hush, "runtime"));

    if (!withModel) {
        return;
    }

    mkdirSync(model, { recursive: true });

    for (const name of [
        "encoder_model_quantized.onnx",
        "decoder_model_merged_quantized.onnx",
        "silero_vad.onnx",
    ]) {
        writeFileSync(join(model, name), "");
    }

    if (legacy) {
        writeFileSync(join(model, "tokenizer.json"), fakeTokenizerJson(terms));
        writeFileSync(
            join(model, "manifest.json"),
            JSON.stringify({ schemaVersion: 1, version: "0.3.0" }),
        );
    } else {
        writeFileSync(join(model, "vocab.json"), fakeVocabJson(terms));
        writeFileSync(
            join(model, "manifest.json"),
            JSON.stringify({
                schemaVersion: 1,
                version: "0.3.1",
                preoptimized: true,
                slimGraph: true,
                optLevel: "extended",
            }),
        );
    }
}
