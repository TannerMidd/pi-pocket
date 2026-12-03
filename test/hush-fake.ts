// A stand-in for Hush's ONNX runtime (`onnxruntime-node`) and model files, for tests: nothing to download. Its Silero
// VAD stand-in scores any frame with a sample louder than 0.02 as speech, and its Moonshine encoder/decoder stand-in
// emits "zyzzyva" (two tokens) for each second of loud audio it got — in either the slim v0.3.1 graph shape (encoder
// emits `encoder_kv.*`) or the legacy v0.3.0 merged shape (`last_hidden_state` + `use_cache_branch`). A session made
// with `optimizedModelFilePath` writes that file, as the real runtime does.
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

class InferenceSession {
    static async create(modelPath, options = {}) {
        const name = basename(modelPath);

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
                    const logits = new Float32Array(32);
                    const next = emitted < 2 * words ? 10 + (emitted % 2) : 2;
                    logits[next] = 10;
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
                const logits = new Float32Array(32);
                const next = emitted < 2 * words ? 10 + (emitted % 2) : 2;
                logits[next] = 10;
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

module.exports = { Tensor, InferenceSession };
`;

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

/** Slim v0.3.1 `vocab.json`, cut down: "▁zyzz" and "yva" make one word. */
const FAKE_VOCAB_JSON = JSON.stringify({
    version: 1,
    byteStart: 3,
    specialIds: [0, 1, 2],
    pieces: FAKE_PIECES,
});

/** Legacy v0.3.0 `tokenizer.json`, cut down: "▁zyzz" and "yva" make one word. */
const FAKE_TOKENIZER_JSON = JSON.stringify({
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
        vocab: Object.fromEntries(FAKE_PIECES.map((piece, id) => [piece, id])),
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

/** Put the stand-in where Hush's setup would put the real ones, in `hush` (`<dataDir>/models/hush`). */
export function fakeEngine(hush: string, { model: withModel = true, legacy = false } = {}): void {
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
        writeFileSync(join(model, "tokenizer.json"), FAKE_TOKENIZER_JSON);
        writeFileSync(
            join(model, "manifest.json"),
            JSON.stringify({ schemaVersion: 1, version: "0.3.0" }),
        );
    } else {
        writeFileSync(join(model, "vocab.json"), FAKE_VOCAB_JSON);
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
