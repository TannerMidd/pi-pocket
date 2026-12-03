/**
 * Pippen voice's synthesis engine: a child process of the server running the FP16 ONNX Pocket TTS model (18.2M active
 * parameters, Kyutai Pocket TTS + Mimi decoder, fine-tuned Pippen voice) on `onnxruntime-node`, with a pure-JS
 * SentencePiece Unigram Viterbi tokenizer. Running in a child process keeps native CPU inference off the main event
 * loop, prevents `libonnxruntime` SONAME collisions with other local ONNX features, and lets the OS reclaim 100% of
 * its memory once idle.
 *
 * Requests (JSON lines on stdin):
 *   `{ id, op: "speak", text, seed? }` — stream 24 kHz mono signed 16-bit PCM chunks (`{ id, chunk }` base64),
 *     ending with `{ id, done: true }`, `{ id, cancelled: true }`, or `{ id, error }`.
 *   `{ op: "cancel", id }` — handled immediately (out of band) to stop a running or queued synthesis at the next step.
 *   `{ id, op: "ping" }` — responds `{ id, ok: true }`.
 *
 * The first line on stdout is `{ ready: true, sampleRate }` once the models and speaker KV cache are loaded, or
 * `{ fatal }` on startup failure.
 *
 * Plain JavaScript, so Node runs it from an npm install too, where it strips no types under node_modules.
 *
 * Usage: node engine.cjs <runtime folder> <model folder>
 */
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { join } = require("node:path");
const { createInterface } = require("node:readline");

const [runtime, model] = process.argv.slice(2);
const DEFAULT_SEED = 42;
const MAX_CHUNK_WORDS = 38;
const INTER_CHUNK_PAUSE_SEC = 0.22;
const FADE_IN_SAMPLES = 120;

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

/** Pure-JS SentencePiece Unigram Viterbi tokenizer (zero native dependencies). */
class SpUnigramTokenizer {
    constructor(vocabPath, scoresPath) {
        this.vocab = JSON.parse(readFileSync(vocabPath, "utf8"));
        this.scores = JSON.parse(readFileSync(scoresPath, "utf8"));
        this.unkId = this.vocab["<unk>"] ?? 0;
        this.maxLen = Math.max(1, ...Object.keys(this.vocab).map((k) => k.length));
    }

    encode(text) {
        let s = text.trim().replace(/\s+/g, " ").replace(/[–—]/g, ",").replace(/[’‘]/g, "'");

        if (!s) {
            return [];
        }

        if (!/[.!?]$/.test(s)) {
            s += ".";
        }

        s = `\u2581${s.replace(/ /g, "\u2581")}`;

        const n = s.length;
        const best = new Float64Array(n + 1).fill(-Infinity);
        const prev = new Int32Array(n + 1).fill(-1);
        const tokId = new Int32Array(n + 1).fill(this.unkId);

        best[0] = 0;

        for (let i = 0; i < n; i++) {
            if (!Number.isFinite(best[i])) {
                continue;
            }

            const maxJ = Math.min(n, i + this.maxLen);
            let matched = false;

            for (let j = i + 1; j <= maxJ; j++) {
                const piece = s.slice(i, j);
                const id = this.vocab[piece];

                if (id !== undefined) {
                    matched = true;

                    const score = best[i] + (this.scores[piece] ?? -10.0);

                    if (score > best[j]) {
                        best[j] = score;
                        prev[j] = i;
                        tokId[j] = id;
                    }
                }
            }

            if (!matched && best[i] - 20.0 > best[i + 1]) {
                best[i + 1] = best[i] - 20.0;
                prev[i + 1] = i;
                tokId[i + 1] = this.unkId;
            }
        }

        const ids = [];

        for (let cur = n; cur > 0; cur = prev[cur]) {
            ids.push(tokId[cur]);
        }

        return ids.reverse();
    }
}

function makeRng(seed) {
    let state = seed >>> 0;

    const next = () => {
        state = (state * 1664525 + 1013904223) >>> 0;

        return (state + 0.5) / 4294967296;
    };

    return () => Math.sqrt(-2 * Math.log(Math.max(1e-12, next()))) * Math.cos(2 * Math.PI * next());
}

function initStates(ort, meta) {
    const states = {};

    for (const item of meta) {
        const size = item.shape.reduce((a, b) => a * b, 1);

        if (item.dtype === "bool") {
            const arr = new Uint8Array(size);

            if (item.fill === "ones") {
                arr.fill(1);
            }

            states[`state_${item.index}`] = new ort.Tensor("bool", arr, item.shape);
        } else if (item.dtype === "int64") {
            states[`state_${item.index}`] = new ort.Tensor(
                "int64",
                new BigInt64Array(size),
                item.shape,
            );
        } else {
            const arr = new Float32Array(size);

            if (item.fill === "nan") {
                arr.fill(NaN);
            }

            states[`state_${item.index}`] = new ort.Tensor("float32", arr, item.shape);
        }
    }

    return states;
}

function cloneStates(ort, states) {
    const out = {};

    for (const [key, tensor] of Object.entries(states)) {
        out[key] = new ort.Tensor(tensor.type, new tensor.data.constructor(tensor.data), [
            ...tensor.dims,
        ]);
    }

    return out;
}

function readF32(filePath) {
    const buf = readFileSync(filePath);

    return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

function floatToPcm16Base64(samples) {
    const buf = Buffer.allocUnsafe(samples.length * 2);

    for (let i = 0; i < samples.length; i++) {
        const clamped = Math.max(-1, Math.min(1, samples[i]));

        buf.writeInt16LE(Math.round(clamped * 32767), i * 2);
    }

    return buf.toString("base64");
}

function silencePcm16Base64(sampleCount) {
    return Buffer.alloc(sampleCount * 2).toString("base64");
}

/** Split an oversized sentence on clause boundaries or words so each piece fits within `MAX_CHUNK_WORDS`. */
function splitLongSentence(sentence) {
    const words = sentence.split(/\s+/).filter(Boolean);

    if (words.length <= MAX_CHUNK_WORDS) {
        return [sentence];
    }

    const clauses = sentence
        .split(/(?<=[,;:])\s+/)
        .map((part) => part.trim())
        .filter(Boolean);
    const pieces = [];
    let current = "";

    const pushCurrent = () => {
        if (current) {
            pieces.push(current);
            current = "";
        }
    };

    for (const clause of clauses) {
        const clauseWords = clause.split(/\s+/).filter(Boolean);

        if (clauseWords.length > MAX_CHUNK_WORDS) {
            pushCurrent();

            for (let i = 0; i < clauseWords.length; i += MAX_CHUNK_WORDS) {
                pieces.push(clauseWords.slice(i, i + MAX_CHUNK_WORDS).join(" "));
            }
        } else if (current && current.split(/\s+/).length + clauseWords.length > MAX_CHUNK_WORDS) {
            pushCurrent();
            current = clause;
        } else {
            current = current ? `${current} ${clause}` : clause;
        }
    }

    pushCurrent();

    return pieces;
}

/** Group sentences up to ~38 words per chunk to preserve natural multi-sentence pacing. */
function splitTextChunks(text) {
    const trimmed = text.trim();

    if (!trimmed) {
        return [];
    }

    const rawSentences = trimmed
        .match(/[^.!?]+[.!?]+|[^.!?]+$/g)
        ?.map((s) => s.trim())
        .filter(Boolean) ?? [trimmed];
    const sentences = rawSentences.flatMap(splitLongSentence);
    const chunks = [];
    let current = "";

    for (const sentence of sentences) {
        if (
            current &&
            current.split(/\s+/).length + sentence.split(/\s+/).length > MAX_CHUNK_WORDS
        ) {
            chunks.push(current);
            current = sentence;
        } else {
            current = current ? `${current} ${sentence}` : sentence;
        }
    }

    if (current) {
        chunks.push(current);
    }

    return chunks;
}

async function init() {
    let ort;
    let bundle;
    let textCond;
    let lmMain;
    let lmFlow;
    let decoder;
    let tokenizer;
    let baseKv;
    let emptySeq;
    let emptyEmb;

    try {
        const req = createRequire(join(runtime, "package.json"));

        ort = req("onnxruntime-node");
        bundle = JSON.parse(readFileSync(join(model, "bundle.json"), "utf8"));

        const requested = Number.parseInt(process.env.PIPPEN_VOICE_THREADS ?? "2", 10);
        const threads =
            Number.isInteger(requested) && requested >= 1 && requested <= 4 ? requested : 2;
        const sessOpts = {
            executionProviders: ["cpu"],
            intraOpNumThreads: threads,
            interOpNumThreads: 1,
            graphOptimizationLevel: "all",
        };

        // Load one after another so initialization memory peaks do not stack.
        textCond = await ort.InferenceSession.create(
            join(model, "text_conditioner_fp16.onnx"),
            sessOpts,
        );
        lmMain = await ort.InferenceSession.create(join(model, "lm_main_fp16.onnx"), sessOpts);
        lmFlow = await ort.InferenceSession.create(join(model, "lm_flow_fp16.onnx"), sessOpts);
        decoder = await ort.InferenceSession.create(
            join(model, "mimi_decoder_fp16.onnx"),
            sessOpts,
        );

        tokenizer = new SpUnigramTokenizer(
            join(model, bundle.tokenizer.vocab),
            join(model, bundle.tokenizer.scores),
        );

        const { d_model: dModel, ldim } = bundle;

        emptySeq = new ort.Tensor("float32", new Float32Array(0), [1, 0, ldim]);
        emptyEmb = new ort.Tensor("float32", new Float32Array(0), [1, 0, dModel]);

        // Prefill reusable Pippen speaker KV cache once at startup.
        const bosArr = readF32(join(model, bundle.bos_before_voice_file));
        const promptArr = readF32(join(model, bundle.voice_prompt_file));
        const prefix = new Float32Array(bosArr.length + promptArr.length);

        prefix.set(bosArr, 0);
        prefix.set(promptArr, bosArr.length);

        baseKv = initStates(ort, bundle.lm_states);

        const prefillOut = await lmMain.run({
            sequence: emptySeq,
            text_embeddings: new ort.Tensor("float32", prefix, [1, prefix.length / dModel, dModel]),
            ...baseKv,
        });

        for (let i = 0; i < bundle.lm_states.length; i++) {
            baseKv[`state_${i}`] = prefillOut[`out_state_${i}`];
        }
    } catch (error) {
        send({ fatal: error instanceof Error ? error.message : String(error) });
        process.exit(1);
    }

    const { ldim, sample_rate: sampleRate } = bundle;
    const noiseStd = Math.sqrt(bundle.default_temperature);
    const interChunkPause = silencePcm16Base64(Math.round(INTER_CHUNK_PAUSE_SEC * sampleRate));

    /** Active or queued request IDs that should stop at the next safe boundary. */
    const cancelled = new Set();
    const pendingIds = new Set();
    let activeId = null;
    let chain = Promise.resolve();

    async function synthChunk(id, chunkText, seed) {
        if (cancelled.has(id)) {
            return false;
        }

        const ids = tokenizer.encode(chunkText);

        if (ids.length === 0) {
            return true;
        }

        const randn = makeRng(seed);
        const textEmb = (
            await textCond.run({
                token_ids: new ort.Tensor("int64", BigInt64Array.from(ids.map(BigInt)), [
                    1,
                    ids.length,
                ]),
            })
        ).embeddings;

        if (cancelled.has(id)) {
            return false;
        }

        const lmStates = cloneStates(ort, baseKv);
        const tOut = await lmMain.run({
            sequence: emptySeq,
            text_embeddings: textEmb,
            ...lmStates,
        });

        for (let i = 0; i < bundle.lm_states.length; i++) {
            lmStates[`state_${i}`] = tOut[`out_state_${i}`];
        }

        if (cancelled.has(id)) {
            return false;
        }

        const decStates = initStates(ort, bundle.dec_states);
        let prevLat = new Float32Array(ldim).fill(NaN);
        const pending = [];
        let emitted = 0;
        let eosSeen = -1;
        const maxFrames = Math.max(30, Math.min(350, ids.length * 6 + 25));

        async function flushDec() {
            const k = pending.length;

            if (k === 0 || cancelled.has(id)) {
                return;
            }

            const flat = new Float32Array(k * ldim);

            for (let i = 0; i < k; i++) {
                flat.set(pending[i], i * ldim);
            }

            pending.length = 0;

            const dOut = await decoder.run({
                latent: new ort.Tensor("float32", flat, [1, k, ldim]),
                ...decStates,
            });

            for (let i = 0; i < bundle.dec_states.length; i++) {
                decStates[`state_${i}`] = dOut[`out_state_${i}`];
            }

            if (cancelled.has(id)) {
                return;
            }

            const pcm = new Float32Array(dOut.audio.data);

            if (emitted === 0) {
                const nFade = Math.min(FADE_IN_SAMPLES, pcm.length);

                for (let i = 0; i < nFade; i++) {
                    pcm[i] *= i / nFade;
                }
            }

            emitted++;
            send({ id, chunk: floatToPcm16Base64(pcm) });
        }

        for (let step = 0; step < maxFrames; step++) {
            if (cancelled.has(id)) {
                return false;
            }

            const sOut = await lmMain.run({
                sequence: new ort.Tensor("float32", prevLat, [1, 1, ldim]),
                text_embeddings: emptyEmb,
                ...lmStates,
            });

            for (let i = 0; i < bundle.lm_states.length; i++) {
                lmStates[`state_${i}`] = sOut[`out_state_${i}`];
            }

            if (cancelled.has(id)) {
                return false;
            }

            const x = new Float32Array(ldim);

            for (let i = 0; i < ldim; i++) {
                x[i] = randn() * noiseStd;
            }

            const fOut = await lmFlow.run({
                c: sOut.conditioning,
                x: new ort.Tensor("float32", x, [1, ldim]),
            });

            prevLat = new Float32Array(fOut.latent.data);
            pending.push(prevLat);

            if (pending.length >= (emitted === 0 ? 1 : 6)) {
                await flushDec();
            }

            if (eosSeen < 0 && sOut.eos_logit.data[0] > bundle.default_eos_threshold) {
                eosSeen = step;
            }

            if (eosSeen >= 0 && step >= eosSeen + 2) {
                break;
            }
        }

        if (cancelled.has(id)) {
            return false;
        }

        await flushDec();

        return !cancelled.has(id);
    }

    async function handleQueued(request) {
        const { id, op } = request;

        activeId = id;
        pendingIds.delete(id);

        try {
            if (op === "ping") {
                send({ id, ok: true });

                return;
            }

            if (op !== "speak") {
                throw new Error("unknown op");
            }

            if (cancelled.has(id)) {
                send({ id, cancelled: true });

                return;
            }

            const text = typeof request.text === "string" ? request.text : "";
            const seed = Number.isInteger(request.seed) ? request.seed : DEFAULT_SEED;
            const chunks = splitTextChunks(text);

            for (let i = 0; i < chunks.length; i++) {
                const ok = await synthChunk(id, chunks[i], seed + i);

                if (!ok) {
                    send({ id, cancelled: true });

                    return;
                }

                if (i + 1 < chunks.length && !cancelled.has(id)) {
                    send({ id, chunk: interChunkPause });
                }
            }

            if (cancelled.has(id)) {
                send({ id, cancelled: true });
            } else {
                send({ id, done: true });
            }
        } catch (error) {
            send({ id, error: error instanceof Error ? error.message : String(error) });
        } finally {
            cancelled.delete(id);
            activeId = null;
        }
    }

    send({ ready: true, sampleRate });

    createInterface({ input: process.stdin }).on("line", (line) => {
        let request;

        try {
            request = JSON.parse(line);
        } catch {
            return;
        }

        if (request.op === "cancel") {
            if (request.id === activeId || pendingIds.has(request.id)) {
                cancelled.add(request.id);
            }

            return;
        }

        if (request.id !== undefined) {
            pendingIds.add(request.id);
        }

        chain = chain.then(() => handleQueued(request));
    });

    process.stdin.on("end", () => {
        if (activeId !== null) {
            cancelled.add(activeId);
        }

        for (const id of pendingIds) {
            cancelled.add(id);
        }

        chain.finally(() => process.exit(0));
    });
}

void init();
