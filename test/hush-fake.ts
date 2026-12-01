// A stand-in for Hush's ONNX runtime (`onnxruntime-node` + `@huggingface/tokenizers`) and model files, for tests:
// nothing to download. Its Silero VAD stand-in scores any frame with a sample louder than 0.02 as speech, and its
// Moonshine encoder/decoder stand-in emits "zyzzyva" for each second of loud audio it got.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const FAKE_ORT = `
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
    static async create(modelPath) {
        const name = basename(modelPath);

        if (name === "silero_vad.onnx") {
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

        if (name === "encoder_model_quantized.onnx") {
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
            async run(feeds) {
                const words = Math.round(feeds.encoder_hidden_states.data[0]);
                const emitted = feeds["past_key_values.0.decoder.key"].dims[2];
                const logits = new Float32Array(32);
                const next = emitted < words ? 10 + (emitted % 2) : 2;
                logits[next] = 10;
                const decKv = new Tensor("float32", new Float32Array(emitted + 1), [1, 1, emitted + 1, 1]);
                const encKv = new Tensor("float32", new Float32Array(1), [1, 1, 1, 1]);
                return {
                    logits: new Tensor("float32", logits, [1, 1, logits.length]),
                    "present.0.decoder.key": decKv,
                    "present.0.decoder.value": decKv,
                    "present.0.encoder.key": encKv,
                    "present.0.encoder.value": encKv,
                };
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

/** Put the stand-in ONNX runtime packages in `runtimeDir` (`<hush>/runtime` or `<models>/pulse-nano-runtime`). */
export function fakeRuntime(runtimeDir: string): void {
    const ortDir = join(runtimeDir, "node_modules", "onnxruntime-node");
    const tokDir = join(runtimeDir, "node_modules", "@huggingface", "tokenizers");

    mkdirSync(ortDir, { recursive: true });
    mkdirSync(tokDir, { recursive: true });
    writeFileSync(join(runtimeDir, "package.json"), "{}");
    writeFileSync(join(ortDir, "package.json"), '{"name":"onnxruntime-node","main":"index.js"}');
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

    writeFileSync(join(model, "tokenizer.json"), "{}");
}
