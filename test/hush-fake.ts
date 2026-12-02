// A stand-in for Hush's ONNX runtime (`onnxruntime-node` + `@huggingface/tokenizers`) and model files, for tests:
// nothing to download. Its Silero VAD stand-in scores any frame with a sample louder than 0.02 as speech, and its
// Moonshine encoder/decoder stand-in emits "zyzzyva" (two tokens) for each second of loud audio it got. A session made
// with `optimizedModelFilePath` writes that file, as the real runtime does.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FAKE_ORT = `
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { basename } = require("node:path");

class Tensor {
    constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
    }
    dispose() {}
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

        const session = InferenceSession.make(name);

        session.release = async () => {};

        return session;
    }

    static make(name) {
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
                outputNames: ["last_hidden_state"],
                async run({ input_values }) {
                    let loud = 0;
                    for (let i = 0; i < input_values.data.length; i++) {
                        if (Math.abs(input_values.data[i]) > 0.02) {
                            loud++;
                        }
                    }
                    const words = Math.round(loud / 16000);
                    return {
                        last_hidden_state: new Tensor("float32", Float32Array.from([words]), [1, 1, 1]),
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

const FAKE_TOKENIZERS = `
class Tokenizer {
    decode(ids) {
        return ids.filter((id) => id === 10 || id === 11).map(() => "zyzzyva").join(" ");
    }
}
module.exports = { Tokenizer };
`;

/** Moonshine's tokenizer, cut down: "▁zyzz" and "yva" make one word. */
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
        vocab: Object.fromEntries(
            [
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
            ].map((piece, id) => [piece, id]),
        ),
    },
});

/** Put the stand-in ONNX runtime packages in `runtimeDir` (`<hush>/runtime` or `<models>/pulse-nano-runtime`). */
export function fakeRuntime(runtimeDir: string): void {
    const ortDir = join(runtimeDir, "node_modules", "onnxruntime-node");
    const tokDir = join(runtimeDir, "node_modules", "@huggingface", "tokenizers");

    mkdirSync(ortDir, { recursive: true });
    mkdirSync(tokDir, { recursive: true });
    writeFileSync(join(runtimeDir, "package.json"), "{}");
    writeFileSync(
        join(ortDir, "package.json"),
        '{"name":"onnxruntime-node","version":"0.0.0-fake","main":"index.js"}',
    );
    writeFileSync(join(ortDir, "index.js"), FAKE_ORT);
    writeFileSync(
        join(tokDir, "package.json"),
        '{"name":"@huggingface/tokenizers","main":"index.js"}',
    );
    writeFileSync(join(tokDir, "index.js"), FAKE_TOKENIZERS);
}

/** Put the stand-in where Hush's setup would put the real ones, in `hush` (`<dataDir>/models/hush`). */
export function fakeEngine(hush: string, { model: withModel = true } = {}): void {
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

    writeFileSync(join(model, "tokenizer.json"), FAKE_TOKENIZER_JSON);
}
