/**
 * Hush's speech engine: a child process of the server running Moonshine Base (ONNX INT8) and Silero VAD directly on
 * `onnxruntime-node` + `@huggingface/tokenizers` (the same runtime Pulse Nano uses, with no `sherpa-onnx` dependency).
 * Running in a child process keeps native inference off the main event loop and lets the OS reclaim 100% of its memory
 * once idle. Audio and text stay in memory: nothing is written to disk, and nothing heard goes to a log.
 *
 * Requests: `{ id, op: "open", stream }`, `{ id, op: "audio", stream, pcm }` (16 kHz mono signed 16-bit PCM, base64),
 * `{ id, op: "close", stream }`. Answers: `{ id, final: string[], partial: string }`, or `{ id, error }`. The first
 * line out is `{ ready: true }` once the model is loaded, or `{ fatal }`.
 *
 * Plain JavaScript, so that Node runs it from an npm install too, where it strips no types under node_modules.
 *
 * Usage: node engine.cjs <runtime folder> <model folder>
 */
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { join } = require("node:path");
const { createInterface } = require("node:readline");

const RATE = 16_000;
/** Words still coming are recognised again after this much new audio, or a sixth of the phrase when that is more. */
const PARTIAL_EVERY = RATE * 0.4;
/** The most audio a phrase still coming holds: the voice detector settles it before then. */
const MAX_PHRASE_SECONDS = 20;
/** Silero VAD's frame size at 16 kHz, in samples (32 ms). */
const WINDOW = 512;
const VAD_START_THRESHOLD = 0.5;
const VAD_END_THRESHOLD = 0.35;
const MIN_SPEECH_SAMPLES = Math.round(RATE * 0.25);
const MIN_SILENCE_SAMPLES = Math.round(RATE * 0.5);
const MAX_SPEECH_SAMPLES = RATE * MAX_PHRASE_SECONDS;
/** Pre-roll kept before speech starts so the first consonant is never clipped (6 frames = 192 ms). */
const PRE_ROLL_FRAMES = 6;
/** Short tail kept after the last speech frame before trimming trailing silence (3 frames = 96 ms). */
const POST_ROLL_FRAMES = 3;

const BOS_TOKEN_ID = 1;
const EOS_TOKEN_ID = 2;
const MAX_DECODE_TOKENS = 256;
/** Fast speech runs past 6 tokens a second; the repetition guard stops loops long before this budget. */
const MIN_DECODE_TOKENS = 12;
const DECODE_TOKENS_PER_SECOND = 9;

const [runtime, model] = process.argv.slice(2);
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

let ort;
let vadSession;
let encoderSession;
let decoderSession;
let tokenizer;
let numLayers = 8;
let numHeads = 8;
let headDim = 52;
let falseTensor;
let trueTensor;

/** Dispose an ONNX tensor if the runtime supports it (safe for test stand-ins). */
function dispose(tensor) {
    if (tensor && typeof tensor.dispose === "function") {
        try {
            tensor.dispose();
        } catch {
            // Already disposed or unmanaged.
        }
    }
}

/** Detect simple repetition loops (single-token or 2..4-token n-gram repeating 3+ times). */
function hasRepetitionLoop(tokens) {
    const len = tokens.length;

    if (len >= 4) {
        const last = tokens[len - 1];

        if (tokens[len - 2] === last && tokens[len - 3] === last && tokens[len - 4] === last) {
            return 3;
        }
    }

    for (let n = 2; n <= 4; n++) {
        if (len >= n * 3) {
            let repeated = true;

            for (let i = 0; i < n; i++) {
                const base = tokens[len - n + i];

                if (tokens[len - 2 * n + i] !== base || tokens[len - 3 * n + i] !== base) {
                    repeated = false;
                    break;
                }
            }

            if (repeated) {
                return n * 2;
            }
        }
    }

    return 0;
}

/** Infer decoder KV dimensions from the merged decoder's input metadata so Tiny and Base both work cleanly. */
function readDecoderShape(session) {
    const inputs = session.inputNames ?? [];
    let layers = 0;

    for (const name of inputs) {
        const match = /^past_key_values\.(\d+)\.decoder\.key$/.exec(name);

        if (match) {
            layers = Math.max(layers, Number(match[1]) + 1);
        }
    }

    if (layers > 0) {
        numLayers = layers;
    }

    const meta = Array.isArray(session.inputMetadata)
        ? session.inputMetadata.find((entry) => entry?.name === "past_key_values.0.decoder.key")
        : undefined;

    if (meta && Array.isArray(meta.shape) && meta.shape.length === 4) {
        if (typeof meta.shape[1] === "number" && meta.shape[1] > 0) {
            numHeads = meta.shape[1];
        }

        if (typeof meta.shape[3] === "number" && meta.shape[3] > 0) {
            headDim = meta.shape[3];
        }
    }
}

async function recognise(samples) {
    if (samples.length < RATE / 10) {
        return "";
    }

    // Skip pure digital silence without invoking the model.
    let peak = 0;

    for (let i = 0; i < samples.length; i++) {
        const abs = Math.abs(samples[i]);

        if (abs > peak) {
            peak = abs;
        }
    }

    if (peak < 1e-4) {
        return "";
    }

    const inputValues = new ort.Tensor("float32", samples, [1, samples.length]);
    let encOut;

    try {
        encOut = await encoderSession.run({ input_values: inputValues });
    } finally {
        dispose(inputValues);
    }

    const hidden = encOut.last_hidden_state;
    const maxTokens = Math.min(
        MAX_DECODE_TOKENS,
        Math.max(MIN_DECODE_TOKENS, Math.ceil((samples.length / RATE) * DECODE_TOKENS_PER_SECOND)),
    );
    const emptyKv = new ort.Tensor("float32", new Float32Array(0), [1, numHeads, 0, headDim]);
    const past = {};

    for (let i = 0; i < numLayers; i++) {
        past[`past_key_values.${i}.decoder.key`] = emptyKv;
        past[`past_key_values.${i}.decoder.value`] = emptyKv;
        past[`past_key_values.${i}.encoder.key`] = emptyKv;
        past[`past_key_values.${i}.encoder.value`] = emptyKv;
    }

    const tokens = [];
    let nextId = BOS_TOKEN_ID;

    try {
        for (let step = 0; step < maxTokens; step++) {
            const inputIds = new ort.Tensor("int64", BigInt64Array.from([BigInt(nextId)]), [1, 1]);
            let out;

            try {
                out = await decoderSession.run({
                    input_ids: inputIds,
                    encoder_hidden_states: hidden,
                    use_cache_branch: step === 0 ? falseTensor : trueTensor,
                    ...past,
                });
            } finally {
                dispose(inputIds);
            }

            const logits = out.logits.data;
            let bestId = 0;
            let bestVal = -Infinity;

            for (let i = 0; i < logits.length; i++) {
                if (logits[i] > bestVal) {
                    bestVal = logits[i];
                    bestId = i;
                }
            }

            dispose(out.logits);

            if (bestId === EOS_TOKEN_ID) {
                for (let i = 0; i < numLayers; i++) {
                    dispose(out[`present.${i}.decoder.key`]);
                    dispose(out[`present.${i}.decoder.value`]);
                    dispose(out[`present.${i}.encoder.key`]);
                    dispose(out[`present.${i}.encoder.value`]);
                }

                break;
            }

            tokens.push(bestId);
            nextId = bestId;

            for (let i = 0; i < numLayers; i++) {
                const dk = `past_key_values.${i}.decoder.key`;
                const dv = `past_key_values.${i}.decoder.value`;
                const ek = `past_key_values.${i}.encoder.key`;
                const ev = `past_key_values.${i}.encoder.value`;

                if (past[dk] !== emptyKv) {
                    dispose(past[dk]);
                }

                if (past[dv] !== emptyKv) {
                    dispose(past[dv]);
                }

                past[dk] = out[`present.${i}.decoder.key`];
                past[dv] = out[`present.${i}.decoder.value`];

                if (step === 0) {
                    past[ek] = out[`present.${i}.encoder.key`];
                    past[ev] = out[`present.${i}.encoder.value`];
                } else {
                    dispose(out[`present.${i}.encoder.key`]);
                    dispose(out[`present.${i}.encoder.value`]);
                }
            }

            const trim = hasRepetitionLoop(tokens);

            if (trim > 0) {
                tokens.length -= trim;
                break;
            }
        }
    } finally {
        dispose(hidden);

        for (const tensor of Object.values(past)) {
            if (tensor !== emptyKv) {
                dispose(tensor);
            }
        }

        dispose(emptyKv);
    }

    if (tokens.length === 0) {
        return "";
    }

    return tokenizer.decode(tokens, { skip_special_tokens: true }).trim();
}

/** Voice activity detector running Silero VAD v4 directly on `onnxruntime-node`, 512 samples (32 ms) per frame. */
class SileroVad {
    h = new ort.Tensor("float32", new Float32Array(2 * 1 * 64), [2, 1, 64]);
    c = new ort.Tensor("float32", new Float32Array(2 * 1 * 64), [2, 1, 64]);
    pending = new Float32Array(0);
    preRoll = [];
    speechFrames = [];
    speechSamples = 0;
    silenceSamples = 0;
    inSpeech = false;
    speechStart = 0;
    seen = 0;
    queue = [];

    async acceptWaveform(samples) {
        let buffer;

        if (this.pending.length > 0) {
            buffer = new Float32Array(this.pending.length + samples.length);
            buffer.set(this.pending);
            buffer.set(samples, this.pending.length);
        } else {
            buffer = samples;
        }

        let at = 0;

        for (; at + WINDOW <= buffer.length; at += WINDOW) {
            const frame = buffer.slice(at, at + WINDOW);

            await this.step(frame);
        }

        this.pending = at < buffer.length ? buffer.slice(at) : new Float32Array(0);
    }

    async step(frame) {
        const x = new ort.Tensor("float32", frame, [1, WINDOW]);
        let out;

        try {
            out = await vadSession.run({ x, h: this.h, c: this.c });
        } finally {
            dispose(x);
        }

        const prob = out.prob.data[0];

        dispose(out.prob);
        dispose(this.h);
        dispose(this.c);
        this.h = out.new_h;
        this.c = out.new_c;

        if (!this.inSpeech) {
            if (prob >= VAD_START_THRESHOLD) {
                this.inSpeech = true;
                this.speechStart = Math.max(0, this.seen - this.preRoll.length * WINDOW);
                this.speechFrames = [...this.preRoll, frame];
                this.speechSamples = this.speechFrames.length * WINDOW;
                this.silenceSamples = 0;
                this.preRoll = [];
            } else {
                this.preRoll.push(frame);

                if (this.preRoll.length > PRE_ROLL_FRAMES) {
                    this.preRoll.shift();
                }
            }
        } else {
            this.speechFrames.push(frame);
            this.speechSamples += WINDOW;

            if (prob < VAD_END_THRESHOLD) {
                this.silenceSamples += WINDOW;
            } else {
                this.silenceSamples = 0;
            }

            if (
                this.silenceSamples >= MIN_SILENCE_SAMPLES ||
                this.speechSamples >= MAX_SPEECH_SAMPLES
            ) {
                this.commit(false);
            }
        }

        this.seen += WINDOW;
    }

    commit(isFlush) {
        if (!this.inSpeech) {
            return;
        }

        const trailingSilentFrames = Math.floor(this.silenceSamples / WINDOW);
        const dropTail = Math.max(0, trailingSilentFrames - POST_ROLL_FRAMES);
        const keepCount = Math.max(0, this.speechFrames.length - dropTail);
        const activeSamples = this.speechSamples - this.silenceSamples;
        const minSamples = isFlush ? RATE / 10 : MIN_SPEECH_SAMPLES;

        if (keepCount > 0 && activeSamples >= minSamples) {
            const merged = new Float32Array(keepCount * WINDOW);

            for (let i = 0; i < keepCount; i++) {
                merged.set(this.speechFrames[i], i * WINDOW);
            }

            this.queue.push({ start: this.speechStart, samples: merged });
        }

        this.inSpeech = false;
        this.speechFrames = [];
        this.speechSamples = 0;
        this.silenceSamples = 0;
        this.preRoll = [];
    }

    flush() {
        if (this.inSpeech && this.pending.length > 0) {
            const padded = new Float32Array(WINDOW);

            padded.set(this.pending);
            this.speechFrames.push(padded);
            this.speechSamples += this.pending.length;
        }

        this.pending = new Float32Array(0);
        this.commit(true);
    }

    isEmpty() {
        return this.queue.length === 0;
    }

    isDetected() {
        return this.inSpeech;
    }

    front() {
        return this.queue[0];
    }

    pop() {
        this.queue.shift();
    }

    dispose() {
        dispose(this.h);
        dispose(this.c);
    }
}

/** One dictation: the voice detector, and the audio of the phrase still coming, from sample `offset` of the stream. */
class Listening {
    vad = new SileroVad();
    phrase = new Float32Array(0);
    offset = 0;
    speaking = false;
    partial = "";
    sinceRecognised = 0;

    async hear(samples) {
        const phrase = new Float32Array(this.phrase.length + samples.length);

        phrase.set(this.phrase);
        phrase.set(samples, this.phrase.length);
        this.phrase = phrase;
        this.sinceRecognised += samples.length;

        await this.vad.acceptWaveform(samples);

        const final = await this.settled();

        if (this.vad.isDetected()) {
            this.speaking = true;
        }

        if (
            this.speaking &&
            this.sinceRecognised >= Math.max(PARTIAL_EVERY, this.phrase.length / 6)
        ) {
            this.partial = await recognise(this.phrase);
            this.sinceRecognised = 0;
        }

        // A second of silence before speech is enough for the detector; older audio goes.
        if (!this.speaking && this.phrase.length > RATE) {
            this.drop(this.phrase.length - RATE);
        }

        return { final, partial: this.partial };
    }

    /** The phrases the detector settled: each recognised once, as a whole. */
    async settled() {
        const final = [];

        while (!this.vad.isEmpty()) {
            const segment = this.vad.front();

            this.vad.pop();

            const text = await recognise(segment.samples);

            if (text !== "") {
                final.push(text);
            }

            this.drop(segment.start + segment.samples.length - this.offset);
            this.speaking = false;
            this.partial = "";
            this.sinceRecognised = 0;
        }

        return final;
    }

    drop(count) {
        const cut = Math.max(0, Math.min(count, this.phrase.length));

        this.phrase = this.phrase.slice(cut);
        this.offset += cut;
    }

    async end() {
        this.vad.flush();

        const final = await this.settled();

        this.vad.dispose();

        return { final, partial: "" };
    }
}

function pcm(base64) {
    if (typeof base64 !== "string") {
        throw new Error("pcm is base64 text");
    }

    const bytes = Buffer.from(base64, "base64");
    const samples = new Float32Array(bytes.length >> 1);

    for (let index = 0; index < samples.length; index++) {
        samples[index] = bytes.readInt16LE(index * 2) / 32768;
    }

    return samples;
}

async function init() {
    try {
        const req = createRequire(join(runtime, "package.json"));

        ort = req("onnxruntime-node");

        const { Tokenizer } = req("@huggingface/tokenizers");
        const threads = Number(process.env.HUSH_THREADS) || 4;
        const asrOptions = {
            executionProviders: ["cpu"],
            intraOpNumThreads: threads,
            interOpNumThreads: 1,
            graphOptimizationLevel: "all",
        };
        const vadOptions = {
            executionProviders: ["cpu"],
            intraOpNumThreads: 1,
            interOpNumThreads: 1,
        };

        [vadSession, encoderSession, decoderSession] = await Promise.all([
            ort.InferenceSession.create(join(model, "silero_vad.onnx"), vadOptions),
            ort.InferenceSession.create(join(model, "encoder_model_quantized.onnx"), asrOptions),
            ort.InferenceSession.create(
                join(model, "decoder_model_merged_quantized.onnx"),
                asrOptions,
            ),
        ]);
        readDecoderShape(decoderSession);
        tokenizer = new Tokenizer(
            JSON.parse(readFileSync(join(model, "tokenizer.json"), "utf8")),
            {},
        );
        falseTensor = new ort.Tensor("bool", [false], [1]);
        trueTensor = new ort.Tensor("bool", [true], [1]);
    } catch (error) {
        send({ fatal: error instanceof Error ? error.message : String(error) });
        process.exit(1);
    }

    const streams = new Map();
    let chain = Promise.resolve();

    send({ ready: true });

    const handle = async (line) => {
        let id;

        try {
            const request = JSON.parse(line);

            id = request.id;

            if (request.op === "open") {
                streams.set(request.stream, new Listening());
                send({ id, final: [], partial: "" });
            } else if (request.op === "audio") {
                const listening = streams.get(request.stream);

                if (listening === undefined) {
                    throw new Error("no such stream");
                }

                send({ id, ...(await listening.hear(pcm(request.pcm))) });
            } else if (request.op === "close") {
                const listening = streams.get(request.stream);

                streams.delete(request.stream);
                send({ id, ...(listening ? await listening.end() : { final: [], partial: "" }) });
            } else {
                throw new Error("unknown op");
            }
        } catch (error) {
            send({ id, error: error instanceof Error ? error.message : String(error) });
        }
    };

    createInterface({ input: process.stdin }).on("line", (line) => {
        chain = chain.then(() => handle(line));
    });

    process.stdin.on("end", () => {
        chain.finally(() => process.exit(0));
    });
}

void init();
