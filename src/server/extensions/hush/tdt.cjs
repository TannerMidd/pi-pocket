/**
 * Hush's Parakeet TDT tiers (Accurate v2 and Multilingual v3): NVIDIA Parakeet TDT (a FastConformer encoder and a
 * token-and-duration transducer) on `onnxruntime-node`. `engine.cjs` loads it for a bundle whose `manifest.json` says
 * `arch: "nemo-tdt"`, and keeps its own voice detector, streams, and protocol. This file holds the NeMo log-mel front
 * end, the `vocab.txt` loader (reading the vocabulary size from the file), a SentencePiece BPE encoder that writes the
 * terms of `terms.json` in the model's vocabulary, and the decoder: greedy, or a beam search over tokens and durations
 * with a prefix-trie bonus for the terms. The bonus goes only to non-blank tokens, so silence never turns into a term,
 * and a term that is begun but not finished gives its bonus back.
 *
 * Bundle files: an encoder (`encoder-model.int4.onnx` for v2 or `encoder-model.int8.onnx` for v3, chosen from
 * `manifest.files` or what is on disk; input `audio_signal` [1, mels, frames] and `length`; output `outputs`
 * [1, dim, steps] and `encoded_lengths`), `decoder_joint-model.int8.onnx` (the prediction network and the joint in one
 * graph, batched), and `vocab.txt` (`<piece> <id>` per line, `<blk>` last). `manifest.featuresSize` gives the number
 * of mel bands (128 for the 0.6B models, 80 for the 110M one).
 *
 * Plain JavaScript, as `engine.cjs` is.
 */
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

const ENCODER_FILES = ["encoder-model.int4.onnx", "encoder-model.int8.onnx"];
const DECODER_FILE = "decoder_joint-model.int8.onnx";
const VOCAB_FILE = "vocab.txt";
/** Control/special pieces in NeMo/SentencePiece vocabularies (v2's `<unk>`/`<blk>` and v3's `<pad>`/`<|...|>`). */
const SPECIAL_PIECE = /^<(?:unk|pad|blk|s|\/s|\|.*\|)>$/;

const N_FFT = 512;
const WIN_LENGTH = 400;
const HOP = 160;
const PREEMPHASIS = 0.97;
const LOG_GUARD = 2 ** -24;
const NORM_EPSILON = 1e-5;
const RATE = 16_000;

/**
 * The longest phrase, in seconds. The encoder's peak memory grows with the audio: the INT4 0.6B model peaks at about
 * 683 MB at 20 s with the voice detector loaded, inside the 850 MB that the Accurate tier may use.
 */
const MAX_PHRASE_SECONDS = 20;
/** The symbols one encoder frame may emit before the decoder must move on (NeMo's `max_symbols`). */
const MAX_SYMBOLS_PER_FRAME = 10;
/**
 * The beam search: `width` hypotheses, each expanded with its `width` best non-blank tokens and every duration. A
 * width of 1 decodes greedily.
 */
const BEAM = Object.freeze({ width: 4 });
/**
 * The term bonus, added to the log-probability of each token that continues a term: `plain` for a token that a term
 * which is not an everyday word reaches, `confusable` for one that only terms which are also everyday words ("Neon",
 * "PiP") reach.
 */
const TERM_BONUS = Object.freeze({ plain: 2, confusable: 1 });

/**
 * A phrase Hush drops: one that holds only fillers ("Um", "Mm-hmm", "Hmm"), or a short one (at most `maxTokens` tokens)
 * whose tokens' mean log-probability is below `floor`. Parakeet writes such words for a cough, a breath, or a click
 * that the voice detector let through (20 of 30 non-speech traps of Hush Bench before this, in streaming); the
 * dictation of real words is far surer (5% of noisy dev phrases are below -0.27).
 */
const UNSURE = Object.freeze({ maxTokens: 3, floor: -0.5 });
/** One filler word, with its punctuation. A phrase is fillers only when each of its words is one. */
const FILLER = /^(?:u+h+|u+m+|h?m+|mm-hmm|uh-huh|a+h+|o+h+|e+r+m*|ugh|huh)[.,!?]*$/i;
const fillersOnly = (text) => text !== "" && text.split(/\s+/).every((word) => FILLER.test(word));

/** Dispose an ONNX tensor and give its memory back now (see `dispose` in `engine.cjs`). */
function dispose(tensor) {
    const buffer = tensor?.data?.buffer;

    if (
        buffer &&
        typeof buffer.transfer === "function" &&
        !buffer.detached &&
        buffer.byteLength > 0
    ) {
        try {
            buffer.transfer(0);
        } catch {
            // A buffer that cannot move keeps its memory until it is collected.
        }
    }

    if (tensor && typeof tensor.dispose === "function") {
        try {
            tensor.dispose();
        } catch {
            // Already disposed or unmanaged.
        }
    }
}

/** A radix-2 FFT of `N_FFT` real samples: writes the power of each bin `0..N_FFT/2` into `power`. */
function createPowerSpectrum() {
    const bits = Math.log2(N_FFT);
    const reverse = new Uint16Array(N_FFT);

    for (let i = 0; i < N_FFT; i++) {
        let x = i;
        let r = 0;

        for (let b = 0; b < bits; b++) {
            r = (r << 1) | (x & 1);
            x >>= 1;
        }

        reverse[i] = r;
    }

    const cos = new Float64Array(N_FFT / 2);
    const sin = new Float64Array(N_FFT / 2);

    for (let k = 0; k < N_FFT / 2; k++) {
        cos[k] = Math.cos((-2 * Math.PI * k) / N_FFT);
        sin[k] = Math.sin((-2 * Math.PI * k) / N_FFT);
    }

    const re = new Float64Array(N_FFT);
    const im = new Float64Array(N_FFT);

    return (frame, power) => {
        for (let i = 0; i < N_FFT; i++) {
            re[reverse[i]] = frame[i];
            im[reverse[i]] = 0;
        }

        for (let size = 2; size <= N_FFT; size <<= 1) {
            const half = size >> 1;
            const stride = N_FFT / size;

            for (let i = 0; i < N_FFT; i += size) {
                for (let j = 0; j < half; j++) {
                    const c = cos[j * stride];
                    const s = sin[j * stride];
                    const a = i + j;
                    const b = a + half;
                    const tr = c * re[b] - s * im[b];
                    const ti = s * re[b] + c * im[b];

                    re[b] = re[a] - tr;
                    im[b] = im[a] - ti;
                    re[a] += tr;
                    im[a] += ti;
                }
            }
        }

        for (let k = 0; k <= N_FFT / 2; k++) {
            power[k] = re[k] * re[k] + im[k] * im[k];
        }
    };
}

/** Slaney-scale mel filters, normalized by area as librosa does, each as its first bin and its weights. */
function melFilters(bands) {
    const bins = N_FFT / 2 + 1;
    const toMel = (hz) =>
        hz < 1000 ? (3 * hz) / 200 : 15 + (27 * Math.log(hz / 1000)) / Math.log(6.4);
    const toHz = (mel) => (mel < 15 ? (200 * mel) / 3 : 1000 * 6.4 ** ((mel - 15) / 27));
    const top = toMel(RATE / 2);
    const edges = Array.from({ length: bands + 2 }, (_, i) => toHz((top * i) / (bands + 1)));
    const filters = [];

    for (let m = 0; m < bands; m++) {
        const [low, centre, high] = [edges[m], edges[m + 1], edges[m + 2]];
        const scale = 2 / (high - low);
        const weights = [];
        let first = -1;

        for (let k = 0; k < bins; k++) {
            const hz = ((RATE / 2) * k) / (bins - 1);
            const value = Math.max(
                0,
                Math.min((hz - low) / (centre - low), (high - hz) / (high - centre)),
            );

            if (value > 0) {
                if (first < 0) {
                    first = k;
                }

                weights[k - first] = value * scale;
            }
        }

        filters.push({
            first: Math.max(0, first),
            weights: Float64Array.from(weights, (w) => w ?? 0),
        });
    }

    return filters;
}

/**
 * The NeMo front end of Parakeet (`AudioToMelSpectrogramPreprocessor`, as in inference): pre-emphasis 0.97, a 512-point
 * FFT of a 400-sample symmetric Hann window every 160 samples with the signal padded by 256 zeros at each end, the power
 * through Slaney mel filters, the log with a guard of 2^-24, and each band normalized to mean 0 and standard deviation 1
 * over the frames the audio fills. Returns the features [bands, frames] and the count of frames that hold audio.
 */
function createMel(bands) {
    const spectrum = createPowerSpectrum();
    const filters = melFilters(bands);
    const window = new Float64Array(N_FFT);
    const offset = (N_FFT - WIN_LENGTH) / 2;

    for (let i = 0; i < WIN_LENGTH; i++) {
        window[offset + i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (WIN_LENGTH - 1)));
    }

    const frame = new Float64Array(N_FFT);
    const power = new Float64Array(N_FFT / 2 + 1);

    return (samples) => {
        const count = samples.length;
        const padded = new Float32Array(count + N_FFT);

        if (count > 0) {
            padded[N_FFT / 2] = samples[0];
        }

        for (let i = 1; i < count; i++) {
            padded[N_FFT / 2 + i] = samples[i] - PREEMPHASIS * samples[i - 1];
        }

        const valid = Math.floor(count / HOP);
        const frames = valid + 1;
        const features = new Float32Array(bands * frames);

        for (let t = 0; t < frames; t++) {
            const start = t * HOP;

            for (let i = 0; i < N_FFT; i++) {
                frame[i] = padded[start + i] * window[i];
            }

            spectrum(frame, power);

            for (let m = 0; m < bands; m++) {
                const { first, weights } = filters[m];
                let sum = 0;

                for (let k = 0; k < weights.length; k++) {
                    sum += power[first + k] * weights[k];
                }

                features[m * frames + t] = Math.log(sum + LOG_GUARD);
            }
        }

        for (let m = 0; m < bands; m++) {
            const row = m * frames;
            let mean = 0;

            for (let t = 0; t < valid; t++) {
                mean += features[row + t];
            }

            mean /= Math.max(1, valid);

            let variance = 0;

            for (let t = 0; t < valid; t++) {
                const d = features[row + t] - mean;

                variance += d * d;
            }

            const scale = 1 / (Math.sqrt(variance / Math.max(1, valid - 1)) + NORM_EPSILON);

            for (let t = 0; t < valid; t++) {
                features[row + t] = (features[row + t] - mean) * scale;
            }

            features.fill(0, row + valid, row + frames);
        }

        return { features, frames, valid };
    };
}

/** Read `vocab.txt`: each line `<piece> <id>`, with `<blk>`, the blank, last. */
function readVocab(path) {
    const pieces = [];

    for (const line of readFileSync(path, "utf8").split("\n")) {
        const at = line.lastIndexOf(" ");

        if (line.trim() === "" || at <= 0) {
            continue;
        }

        const field = line.slice(at + 1).trim();
        const id = Number(field);

        if (field === "" || !Number.isInteger(id) || id < 0 || id > 65_535) {
            throw new Error("vocab.txt has a line Hush does not know");
        }

        pieces[id] = line.slice(0, at);
    }

    const blank = pieces.length - 1;

    if (pieces[blank] !== "<blk>" || pieces.includes(undefined)) {
        throw new Error("vocab.txt has gaps, or no <blk> last");
    }

    return createVocab(pieces);
}

/** A vocabulary from its pieces (the blank last): decoding to text, and SentencePiece BPE encoding of text. */
function createVocab(pieces) {
    const blank = pieces.length - 1;
    const ids = new Map(pieces.map((piece, id) => [piece, id]));
    const skip = new Set([blank]);

    for (let id = 0; id < pieces.length; id++) {
        if (SPECIAL_PIECE.test(pieces[id])) {
            skip.add(id);
        }
    }

    return {
        pieces,
        blank,
        /** The text of token ids: pieces joined, "▁" as a space, runs of spaces as one. */
        decode(tokens) {
            let text = "";

            for (const id of tokens) {
                if (!skip.has(id) && id >= 0 && id < blank) {
                    text += pieces[id];
                }
            }

            return text.replaceAll("▁", " ").replace(/\s+/g, " ").trim();
        },
        /**
         * The token ids SentencePiece's BPE gives `text`: its characters, with "▁" for each space and one before the
         * first word, merged pair by pair, the pair whose piece ranks first (the lowest id) first, the leftmost on a
         * tie. Undefined when a character is not in the vocabulary.
         */
        encode(text) {
            const symbols = [...`▁${text.trim().replace(/\s+/g, "▁")}`];

            if (symbols.some((symbol) => !ids.has(symbol))) {
                return undefined;
            }

            for (;;) {
                let best = -1;
                let bestId = Infinity;

                for (let i = 0; i + 1 < symbols.length; i++) {
                    const id = ids.get(symbols[i] + symbols[i + 1]);

                    if (id !== undefined && !skip.has(id) && id < bestId) {
                        best = i;
                        bestId = id;
                    }
                }

                if (best < 0) {
                    break;
                }

                symbols.splice(best, 2, symbols[best] + symbols[best + 1]);
            }

            return symbols.map((symbol) => ids.get(symbol));
        },
    };
}

/**
 * The term bias for this vocabulary from `[{ ids, confusable? }]`: a trie of the terms' token ids. A node is `plain`
 * when a term that is not an everyday word runs through it, `end` when a term ends there, and `endPlain` when such a
 * term ends there; `depth` counts its tokens.
 */
function createTermTrie(terms, pieces, bonus = TERM_BONUS) {
    const root = { next: new Map(), plain: false, end: false, endPlain: false, depth: 0 };

    for (const term of terms) {
        let node = root;

        for (const id of term.ids) {
            let child = node.next.get(id);

            if (child === undefined) {
                child = {
                    next: new Map(),
                    plain: false,
                    end: false,
                    endPlain: false,
                    depth: node.depth + 1,
                };
                node.next.set(id, child);
            }

            child.plain ||= term.confusable !== true;
            node = child;
        }

        node.end = true;
        node.endPlain ||= term.confusable !== true;
    }

    // A token that begins a word or is not a letter or digit ends the word before it: a term ends only there.
    const boundary = pieces.map((piece) => piece.startsWith("▁") || !/^[\p{L}\p{N}]/u.test(piece));

    return { root, boundary, bonus };
}

/**
 * What a term that ended at `node` gives back of the `held` bonus when it is kept: nothing for a term that is not an
 * everyday word; for one that is ("Pi", whose path "Pi Pocket" shares), what it got above the confusable rate.
 */
const overpaid = (trie, node, held) =>
    node.endPlain ? 0 : Math.max(0, held - node.depth * trie.bonus.confusable);

/**
 * The term bias after token `id`, from trie state `node` with `held` bonus, of which `safe` is kept whatever follows:
 * `{ node, held, safe, bonus }`, with the bonus to add to this token's score. A term that ended at `node` keeps its
 * share when `id` begins the next word, and a longer term may still go on from it; a path that `id` cannot continue
 * gives back what is not kept; and `id` may begin a new term.
 */
function advanceTerm(trie, node, held, id, safe = 0) {
    let kept = safe;

    if (node.end && trie.boundary[id]) {
        kept = held - overpaid(trie, node, held);
    }

    const child = node.next.get(id);

    if (child !== undefined) {
        const add = child.plain ? trie.bonus.plain : trie.bonus.confusable;

        return { node: child, held: held + add, safe: kept, bonus: add };
    }

    const lost = held - kept;
    const start = trie.root.next.get(id);

    if (start !== undefined) {
        const add = start.plain ? trie.bonus.plain : trie.bonus.confusable;

        return { node: start, held: add, safe: 0, bonus: add - lost };
    }

    return { node: trie.root, held: 0, safe: 0, bonus: lost > 0 ? -lost : 0 };
}

/** The bonus a hypothesis gives back when the phrase ends: what a term that ends there overpaid, else what is not kept. */
const unfinished = (trie, hyp) =>
    trie === undefined || hyp.node === undefined
        ? 0
        : hyp.node.end
          ? overpaid(trie, hyp.node, hyp.held)
          : hyp.held - hyp.safe;

/** Log-softmax of `values[from..to)` into a new array. */
function logSoftmax(values, from, to) {
    let max = -Infinity;

    for (let i = from; i < to; i++) {
        if (values[i] > max) {
            max = values[i];
        }
    }

    let sum = 0;

    for (let i = from; i < to; i++) {
        sum += Math.exp(values[i] - max);
    }

    const log = max + Math.log(sum);
    const out = new Float64Array(to - from);

    for (let i = from; i < to; i++) {
        out[i - from] = values[i] - log;
    }

    return out;
}

/** The ids of the `k` largest of `values[0..count)` other than `except`, largest first. */
function topK(values, count, except, k) {
    const best = [];

    for (let i = 0; i < count; i++) {
        if (i === except) {
            continue;
        }

        if (best.length < k || values[i] > values[best[best.length - 1]]) {
            let at = Math.min(best.length, k - 1);

            best[at] = i;

            while (at > 0 && values[best[at]] > values[best[at - 1]]) {
                [best[at], best[at - 1]] = [best[at - 1], best[at]];
                at--;
            }
        }
    }

    return best;
}

const logAddExp = (a, b) => {
    const max = Math.max(a, b);

    return max === -Infinity ? max : max + Math.log(Math.exp(a - max) + Math.exp(b - max));
};

/** Pick the encoder ONNX file from `manifest.files`, else the first known file present in `model`. */
function resolveEncoderFile(model, manifest) {
    const manifestFiles = manifest?.files;

    if (manifestFiles && typeof manifestFiles === "object") {
        const listed = Object.keys(manifestFiles).find((name) =>
            /^encoder-model\..+\.onnx$/.test(name),
        );

        if (listed !== undefined) {
            return listed;
        }
    }

    for (const candidate of ENCODER_FILES) {
        if (existsSync(join(model, candidate))) {
            return candidate;
        }
    }

    return ENCODER_FILES[0];
}

/**
 * Load the model of a `nemo-tdt` bundle. `load(name, options)` opens one ONNX file as `engine.cjs` does (pre-optimized
 * bundles straight from disk). Returns `recognise(samples, bias)` and `loadTermBias(path, everydayRules)`.
 */
async function loadTdt({ ort, model, manifest, threads, load }) {
    const bands = Number(manifest?.featuresSize) || 128;
    const multilingual = manifest?.tier === "multilingual";
    const encoderFile = resolveEncoderFile(model, manifest);
    const vocab = readVocab(join(model, VOCAB_FILE));
    const mel = createMel(bands);
    // As in `engine.cjs`: no memory arena for the encoder, whose buffers grow with the audio. The decoder runs once per
    // step on a few hundred numbers, where one thread is faster than four.
    const encoder = await load(encoderFile, {
        executionProviders: ["cpu"],
        intraOpNumThreads: threads,
        interOpNumThreads: 1,
        enableCpuMemArena: false,
        enableMemPattern: false,
    });
    const decoder = await load(DECODER_FILE, {
        executionProviders: ["cpu"],
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
        enableCpuMemArena: false,
        enableMemPattern: false,
    });
    const stateMeta = Array.isArray(decoder.inputMetadata)
        ? decoder.inputMetadata.find((entry) => entry?.name === "input_states_1")
        : undefined;
    const layers = typeof stateMeta?.shape?.[0] === "number" ? stateMeta.shape[0] : 2;
    const hidden = typeof stateMeta?.shape?.[2] === "number" ? stateMeta.shape[2] : 640;
    const stateSize = layers * hidden;
    const tokens = vocab.pieces.length;
    let durations = 0;
    /** The last phrase's token count, the sum of their log-probabilities without the term bonus, and its frames. */
    let last = { tokens: 0, heard: 0, frames: 0 };

    /**
     * One batched decoder step: each hypothesis's last token and state, with encoder frame `frame` of `dim` numbers.
     * Returns the joint's output of each (its token logits, then its duration logits) and the new states.
     */
    async function step(hyps, frame, dim) {
        const n = hyps.length;
        const encoderOut = new Float32Array(n * dim);
        const targets = new Int32Array(n);
        const lengths = new Int32Array(n).fill(1);
        const s1 = new Float32Array(n * stateSize);
        const s2 = new Float32Array(n * stateSize);

        for (let b = 0; b < n; b++) {
            encoderOut.set(frame, b * dim);
            targets[b] = hyps[b].last;

            for (let l = 0; l < layers; l++) {
                s1.set(hyps[b].s1.subarray(l * hidden, (l + 1) * hidden), (l * n + b) * hidden);
                s2.set(hyps[b].s2.subarray(l * hidden, (l + 1) * hidden), (l * n + b) * hidden);
            }
        }

        const feeds = {
            encoder_outputs: new ort.Tensor("float32", encoderOut, [n, dim, 1]),
            targets: new ort.Tensor("int32", targets, [n, 1]),
            target_length: new ort.Tensor("int32", lengths, [n]),
            input_states_1: new ort.Tensor("float32", s1, [layers, n, hidden]),
            input_states_2: new ort.Tensor("float32", s2, [layers, n, hidden]),
        };
        let out;

        try {
            out = await decoder.run(feeds);
        } finally {
            for (const tensor of Object.values(feeds)) {
                dispose(tensor);
            }
        }

        try {
            const logits = Float32Array.from(out.outputs.data);
            const width = logits.length / n;
            const states = [];

            for (let b = 0; b < n; b++) {
                const n1 = new Float32Array(stateSize);
                const n2 = new Float32Array(stateSize);

                for (let l = 0; l < layers; l++) {
                    const from = (l * n + b) * hidden;

                    n1.set(out.output_states_1.data.subarray(from, from + hidden), l * hidden);
                    n2.set(out.output_states_2.data.subarray(from, from + hidden), l * hidden);
                }

                states.push({ s1: n1, s2: n2 });
            }

            durations = width - tokens;

            return { logits, width, states };
        } finally {
            for (const tensor of Object.values(out)) {
                dispose(tensor);
            }
        }
    }

    /** Greedy TDT decoding, as NeMo's `greedy`: the best token and the best duration at each step. */
    async function greedy(frames, count, dim) {
        let hyp = {
            last: vocab.blank,
            s1: new Float32Array(stateSize),
            s2: new Float32Array(stateSize),
        };
        const out = [];
        let heard = 0;
        let t = 0;
        let here = 0;

        while (t < count) {
            const { logits, states } = await step(
                [hyp],
                frames.subarray(t * dim, (t + 1) * dim),
                dim,
            );
            let id = 0;

            for (let i = 1; i < tokens; i++) {
                if (logits[i] > logits[id]) {
                    id = i;
                }
            }

            let duration = 0;

            for (let i = 1; i < logits.length - tokens; i++) {
                if (logits[tokens + i] > logits[tokens + duration]) {
                    duration = i;
                }
            }

            if (id !== vocab.blank) {
                out.push(id);
                heard += logSoftmax(logits, 0, tokens)[id];
                hyp = { last: id, ...states[0] };
                here++;
            }

            if (duration > 0) {
                t += duration;
                here = 0;
            } else if (id === vocab.blank || here >= MAX_SYMBOLS_PER_FRAME) {
                t += 1;
                here = 0;
            }
        }

        return { ids: out, heard };
    }

    /**
     * Beam search over tokens and durations. Each round expands, in one batched decoder step, the hypotheses that stand
     * at the earliest frame: a blank moves 1 to 4 frames on (a blank's duration 0 counts as 1, as in greedy decoding);
     * each of the `width` best tokens stays (duration 0) or moves on. A frame past the last is the last, so finished
     * paths meet. Hypotheses with the same tokens at the same frame merge; of the ones with the same tokens at other
     * frames, only the best stays, so that one wording cannot fill the beam with its durations; then the `width` best
     * are kept. With `trie`, each token gets its term bonus (`advanceTerm`), and a term left unfinished at the end gives
     * its bonus back.
     */
    async function beam(frames, count, dim, trie, width) {
        let hyps = [
            {
                tokens: [],
                key: "",
                score: 0,
                heard: 0,
                t: 0,
                here: 0,
                last: vocab.blank,
                s1: new Float32Array(stateSize),
                s2: new Float32Array(stateSize),
                node: trie?.root,
                held: 0,
                safe: 0,
            },
        ];
        const limit = (count + 1) * (MAX_SYMBOLS_PER_FRAME + 1);

        for (let round = 0; round < limit; round++) {
            let at = Infinity;

            for (const hyp of hyps) {
                if (hyp.t < at) {
                    at = hyp.t;
                }
            }

            if (at >= count) {
                break;
            }

            const group = hyps.filter((hyp) => hyp.t === at);
            const next = hyps.filter((hyp) => hyp.t !== at);
            const {
                logits,
                width: row,
                states,
            } = await step(group, frames.subarray(at * dim, (at + 1) * dim), dim);

            for (let b = 0; b < group.length; b++) {
                const hyp = group[b];
                const base = b * row;
                const tokenLog = logSoftmax(logits, base, base + tokens);
                const durationLog =
                    row > tokens ? logSoftmax(logits, base + tokens, base + row) : [0, 0];
                const blankLog = tokenLog[vocab.blank];

                for (let d = 1; d < durationLog.length; d++) {
                    next.push({
                        ...hyp,
                        score:
                            hyp.score +
                            blankLog +
                            (d === 1 ? logAddExp(durationLog[0], durationLog[1]) : durationLog[d]),
                        t: Math.min(count, hyp.t + d),
                        here: 0,
                    });
                }

                for (const id of topK(tokenLog, tokens, vocab.blank, width)) {
                    const term = trie
                        ? advanceTerm(trie, hyp.node, hyp.held, id, hyp.safe)
                        : undefined;
                    const score = hyp.score + tokenLog[id] + (term?.bonus ?? 0);
                    const heard = hyp.heard + tokenLog[id];
                    const extended = [...hyp.tokens, id];
                    const key = `${hyp.key},${id}`;

                    for (let d = 0; d < durationLog.length; d++) {
                        if (d === 0 && hyp.here + 1 >= MAX_SYMBOLS_PER_FRAME) {
                            continue;
                        }

                        next.push({
                            tokens: extended,
                            key,
                            heard,
                            score: score + durationLog[d],
                            t: Math.min(count, hyp.t + d),
                            here: d === 0 ? hyp.here + 1 : 0,
                            last: id,
                            s1: states[b].s1,
                            s2: states[b].s2,
                            node: term?.node,
                            held: term?.held ?? 0,
                            safe: term?.safe ?? 0,
                        });
                    }
                }
            }

            const merged = new Map();

            for (const hyp of next) {
                const at = `${hyp.t}:${hyp.key}`;
                const seen = merged.get(at);

                if (seen === undefined) {
                    merged.set(at, hyp);
                } else {
                    const score = logAddExp(seen.score, hyp.score);

                    merged.set(at, { ...(hyp.score > seen.score ? hyp : seen), score });
                }
            }

            const wordings = new Map();

            for (const hyp of merged.values()) {
                const seen = wordings.get(hyp.key);

                if (seen === undefined || hyp.score > seen.score) {
                    wordings.set(hyp.key, hyp);
                }
            }

            hyps = [...wordings.values()].sort((a, b) => b.score - a.score).slice(0, width);
        }

        let best = hyps[0];

        for (const hyp of hyps) {
            if (hyp.score - unfinished(trie, hyp) > best.score - unfinished(trie, best)) {
                best = hyp;
            }
        }

        return { ids: best.tokens, heard: best.heard, term: best.node?.end === true };
    }

    return {
        maxPhraseSeconds: MAX_PHRASE_SECONDS,
        vocab,
        /** The token count of the joint's duration head, once a step has run (5 for durations 0 to 4). */
        get durations() {
            return durations;
        },
        get last() {
            return last;
        },
        /**
         * The term bias of `terms.json` in this vocabulary: each term whose text BPE-encodes and decodes back the same.
         * `everydayRules` (from `engine.cjs`) reads its `everyday` list. Undefined when no term is left, or the file
         * cannot be read: dictation then decodes without it.
         */
        loadTermBias(path, everydayRules) {
            try {
                const raw = JSON.parse(readFileSync(path, "utf8"));

                if (raw?.version !== 1 || !Array.isArray(raw.terms)) {
                    return undefined;
                }

                const terms = [];

                for (const term of raw.terms) {
                    const ids =
                        typeof term?.text === "string" ? vocab.encode(term.text) : undefined;

                    if (ids !== undefined && ids.length > 0 && vocab.decode(ids) === term.text) {
                        terms.push({ ids, confusable: term.confusable === true });
                    }
                }

                return terms.length > 0
                    ? {
                          ...createTermTrie(terms, vocab.pieces),
                          everyday: everydayRules(raw.everyday),
                      }
                    : undefined;
            } catch {
                return undefined;
            }
        },
        /** Recognise one phrase; `bias` (from `loadTermBias`) boosts the terms it holds. */
        async recognise(samples, bias, width = BEAM.width) {
            const { features, frames, valid } = mel(samples);
            const signal = new ort.Tensor("float32", features, [1, bands, frames]);
            const length = new ort.Tensor("int64", BigInt64Array.from([BigInt(valid)]), [1]);
            let out;

            try {
                out = await encoder.run({ audio_signal: signal, length });
            } finally {
                dispose(signal);
                dispose(length);
            }

            let dim;
            let count;
            let encoded;

            try {
                const steps = out.outputs.dims[2];
                const raw = out.outputs.data;

                dim = out.outputs.dims[1];
                count = Math.min(Number(out.encoded_lengths.data[0]), steps);
                // Frame-major, so that each step reads one frame's numbers in a row.
                encoded = new Float32Array(count * dim);

                for (let d = 0; d < dim; d++) {
                    for (let t = 0; t < count; t++) {
                        encoded[t * dim + d] = raw[d * steps + t];
                    }
                }
            } finally {
                for (const tensor of Object.values(out)) {
                    dispose(tensor);
                }
            }

            const { ids, heard, term } =
                width > 1 || bias
                    ? await beam(encoded, count, dim, bias, Math.max(1, width))
                    : await greedy(encoded, count, dim);

            last = { tokens: ids.length, heard, frames: count };

            const text = vocab.decode(ids);
            // A short phrase that ends on an in-house term may have needed the term's bonus: it stays.
            const unsure =
                term !== true &&
                ids.length > 0 &&
                ids.length <= UNSURE.maxTokens &&
                heard / ids.length < UNSURE.floor;

            // `FILLER` is English-only ("Er" is German "he", "Um" is Portuguese "one"), so skip it on Multilingual.
            const drop = unsure || (!multilingual && fillersOnly(text));

            return drop ? "" : text;
        },
    };
}

module.exports = {
    BEAM,
    fillersOnly,
    MAX_PHRASE_SECONDS,
    TERM_BONUS,
    advanceTerm,
    createMel,
    createTermTrie,
    createVocab,
    loadTdt,
    readVocab,
    resolveEncoderFile,
};
