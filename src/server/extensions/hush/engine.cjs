/**
 * Hush's speech engine: a child process of the server running Moonshine Base (ONNX INT8) and Silero VAD directly on
 * `onnxruntime-node` (the runtime Pulse Nano uses, with no `sherpa-onnx` dependency), with a decode-only tokenizer of
 * its own built from the model's `vocab.json` (or legacy `tokenizer.json` for un-updated v0.3.0 installs). Running in
 * a child process keeps native inference off the main event loop and lets the OS take back all its memory once idle.
 * Audio and text stay in memory: nothing heard is written to disk or to a log. Pre-optimized v0.3.1 bundles load
 * straight from the model folder; older un-optimized bundles cache their optimized graphs and tokenizer table in the
 * cache folder once per machine.
 *
 * Requests: `{ id, op: "open", stream, bias, beam }` (`bias: false` decodes without the term bias of `terms.json`,
 * `beam: false` decodes settled phrases greedily, as partials always are), `{ id, op: "audio", stream, pcm }` (16 kHz mono signed 16-bit PCM, base64), `{ id, op: "close", stream }`.
 * Answers: `{ id, final: string[], partial: string }`, or `{ id, error }`. The first line out is `{ ready: true }` once
 * the model is loaded, or `{ fatal }`.
 *
 * Plain JavaScript, so that Node runs it from an npm install too, where it strips no types under node_modules.
 *
 * A bundle whose `manifest.json` says `arch: "nemo-tdt"` (Hush's Accurate and Multilingual tiers, NVIDIA Parakeet TDT)
 * is recognised by `tdt.cjs` instead, with the same voice detector, streams, and requests. Accurate loads its own term
 * bias from `terms.json`; Multilingual leaves that English-only bias off so it does not skew other languages.
 *
 * Usage: node engine.cjs <runtime folder> <model folder> [cache folder]
 * The cache folder is `cache` beside the model folder when not given: Hush's setup and updates replace only the model
 * folder, so they never see it, and Remove deletes it with the rest.
 */
const {
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    renameSync,
    statSync,
    unlinkSync,
    writeFileSync,
} = require("node:fs");
const { createRequire } = require("node:module");
const { basename, dirname, join } = require("node:path");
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

/**
 * Term biasing: a shallow-fusion bonus to the logits of in-house terms (`terms.json`) in greedy decoding. A term's
 * first token gets `start` (only the rare first tokens the list names), a token that continues a started term gets
 * `continue`, and a bonus counts only for a token within `window` of the best logit, or `confusableWindow` for a
 * token that only terms that are also everyday words reach ("neon", "pip"). A start that the next step cannot
 * continue (no token of the term within `lookahead` of that step's best logit, or `confusableWindow`) is dropped: one
 * extra decoder step, which the next step reuses when the start stays.
 */
const TERM_BIAS = Object.freeze({
    start: 1.5,
    continue: 2.5,
    window: 5,
    lookahead: 2,
    confusableWindow: 1.5,
});

/**
 * Beam search for a settled phrase (partials stay greedy): `width` hypotheses, each decoded one after another with
 * batch 1, and the one whose summed log-probability divided by its length to the power `lengthPenalty` is highest
 * wins. The term bias adds its bonuses to the log-probabilities of the tokens it lifts (`expand`).
 */
const FINAL_BEAM = Object.freeze({ width: 3, lengthPenalty: 1.0 });

/** The level of the graph optimization each model gets once, before it is cached: it emits only portable CPU ops. */
const CACHE_OPTIMIZATION = "extended";
/** The form of the tokenizer's cached table: a change of it makes the table again. */
const TABLE_FORMAT = 1;
/** A temporary file of the cache this old is one a stopped engine left behind. */
const STALE_TEMP_MS = 10 * 60_000;

const [runtime, model, cacheArgument] = process.argv.slice(2);
const cacheDir = model ? (cacheArgument ?? join(dirname(model), "cache")) : "";
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

let ort;
let vadSession;
let encoderSession;
/** The Parakeet TDT model (`tdt.cjs`), for a bundle whose manifest says `arch: "nemo-tdt"`: it then recognises. */
let tdt;
let decoderSession;
let tokenizer;
/** The term bias of `terms.json`, from `loadTermBias`: a dictation opened with `bias: false` goes without. */
let termBias;
let numLayers = 8;
let numHeads = 8;
let headDim = 52;
let falseTensor;
let trueTensor;
/** An empty `encoder_hidden_states`: after the first step the decoder reads the encoder's keys and values instead. */
let noHiddenTensor;
/** The outputs of a decoder step after the first: the encoder's keys and values do not change, so they stay native. */
let laterStepFetches;
/** Whether the encoder emits cross-attention keys and values (`encoder_kv.{i}.{key,value}`), skipping the merged `If`. */
let encoderEmitsKv = false;

const utf8 = new TextDecoder();

/** The `clean_up_tokenization` step of `@huggingface/tokenizers`' decode. */
function cleanUpTokenization(text) {
    return text
        .replace(/ \./g, ".")
        .replace(/ \?/g, "?")
        .replace(/ !/g, "!")
        .replace(/ ,/g, ",")
        .replace(/ ' /g, "'")
        .replace(/ n't/g, "n't")
        .replace(/ 'm/g, "'m")
        .replace(/ 's/g, "'s")
        .replace(/ 've/g, "'ve")
        .replace(/ 're/g, "'re");
}

/**
 * Decode token ids as `@huggingface/tokenizers` does for Moonshine's tokenizer, with `skip_special_tokens`: drop the
 * special ids and those past the vocabulary, then Replace("▁", " "), ByteFallback, Fuse, Strip(" ", 1, 0), and the
 * clean-up. `table` holds each id's piece (`pieces`), the special ids, and either a contiguous `byteStart` (for
 * `vocab.json`, where `<0x00>..<0xFF>` sit at `byteStart..byteStart+255`) or an explicit `bytes` list of `[id, byte]`.
 */
function createTokenizer(table) {
    const { pieces } = table;
    const special = new Set(table.specialIds);
    const byteStart = typeof table.byteStart === "number" ? table.byteStart : -1;
    const byteEnd = byteStart >= 0 ? byteStart + 255 : -1;
    const bytes = byteStart >= 0 ? undefined : new Map(table.bytes);

    return {
        decode(ids) {
            const out = [];
            const pending = [];

            const flush = () => {
                if (pending.length > 0) {
                    out.push(utf8.decode(Uint8Array.from(pending)));
                    pending.length = 0;
                }
            };

            for (const id of ids) {
                if (special.has(id) || id < 0 || id >= pieces.length) {
                    continue;
                }

                const byte =
                    bytes !== undefined
                        ? bytes.get(id)
                        : id >= byteStart && id <= byteEnd
                          ? id - byteStart
                          : undefined;

                if (byte === undefined) {
                    flush();
                    out.push(pieces[id].replaceAll("▁", " "));
                } else {
                    pending.push(byte);
                }
            }

            flush();

            const text = out.join("");

            return cleanUpTokenization(text.startsWith(" ") ? text.slice(1) : text);
        },
    };
}

/** The decoder chain `createTokenizer` reproduces: another tokenizer would decode differently, so it is refused. */
const KNOWN_DECODER = JSON.stringify({
    type: "Sequence",
    decoders: [
        { type: "Replace", pattern: { String: "▁" }, content: " " },
        { type: "ByteFallback" },
        { type: "Fuse" },
        { type: "Strip", content: " ", start: 1, stop: 0 },
    ],
});

/** Extract `[id, byte]` pairs for SentencePiece `<0xHH>` byte-fallback pieces. */
function bytePieces(pieces) {
    const bytes = [];

    for (const [id, piece] of pieces.entries()) {
        if (piece.length !== 6 || !piece.startsWith("<0x")) {
            continue;
        }

        const match = /^<0x([0-9A-Fa-f]{2})>$/.exec(piece);

        if (match) {
            bytes.push([id, Number.parseInt(match[1], 16)]);
        }
    }

    return bytes;
}

/** Read the table `createTokenizer` needs out of a slim `vocab.json`. */
function vocabTable(path) {
    const raw = JSON.parse(readFileSync(path, "utf8"));

    if (raw?.version !== 1 || !Array.isArray(raw.pieces) || !Array.isArray(raw.specialIds)) {
        throw new Error("vocab.json has a format Hush does not know");
    }

    const specialIds = raw.specialIds.filter(
        (id) => Number.isInteger(id) && id >= 0 && id < raw.pieces.length,
    );
    const hasContiguousBytes =
        Number.isInteger(raw.byteStart) &&
        raw.byteStart >= 0 &&
        raw.byteStart + 255 < raw.pieces.length &&
        raw.pieces[raw.byteStart] === "<0x00>" &&
        raw.pieces[raw.byteStart + 255] === "<0xFF>";

    if (hasContiguousBytes) {
        return { pieces: raw.pieces, specialIds, byteStart: raw.byteStart };
    }

    return { pieces: raw.pieces, specialIds, bytes: bytePieces(raw.pieces) };
}

/** Read the table `createTokenizer` needs out of a legacy `tokenizer.json`. */
function tokenizerTable(path) {
    const raw = JSON.parse(readFileSync(path, "utf8"));

    if (raw?.model?.type !== "BPE" || JSON.stringify(raw.decoder) !== KNOWN_DECODER) {
        throw new Error("tokenizer.json has a decoder Hush does not know");
    }

    const pieces = [];

    for (const [piece, id] of Object.entries(raw.model.vocab)) {
        pieces[id] = piece;
    }

    if (pieces.length !== Object.keys(raw.model.vocab).length || pieces.includes(undefined)) {
        throw new Error("tokenizer.json has gaps in its vocabulary");
    }

    const specialIds = (raw.added_tokens ?? [])
        .filter((token) => token.special === true && token.id < pieces.length)
        .map((token) => token.id);

    return { pieces, specialIds, bytes: bytePieces(pieces) };
}

/** Dispose an ONNX tensor whose data the engine still uses elsewhere (safe for test stand-ins). */
function disposeKeepingData(tensor) {
    if (tensor && typeof tensor.dispose === "function") {
        try {
            tensor.dispose();
        } catch {
            // Already disposed or unmanaged.
        }
    }
}

/**
 * Dispose an ONNX tensor and free its data now. `dispose()` does nothing for a CPU tensor, and V8 would keep its
 * `ArrayBuffer` until a later garbage collection: `transfer(0)` gives the memory back at once.
 */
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

    disposeKeepingData(tensor);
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

/**
 * Build the term trie from `[{ ids, confusable? }]` and the term-start ids. A node is `plain` when a term that is not
 * an everyday word (`confusable` false) runs through it: a token only confusable terms reach gets its bonus only
 * within `confusableWindow` of the best logit, so an everyday word such as "neon" or "pip" keeps its own case.
 */
function createBias(terms, startIds, options = {}) {
    const root = new Map();
    let depth = 0;

    for (const term of terms) {
        let children = root;

        depth = Math.max(depth, term.ids.length);

        for (const id of term.ids) {
            let node = children.get(id);

            if (node === undefined) {
                node = { next: new Map(), plain: false };
                children.set(id, node);
            }

            node.plain ||= term.confusable !== true;
            children = node.next;
        }
    }

    return {
        ...TERM_BIAS,
        ...options,
        root,
        depth,
        starts: startIds.filter((id) => root.has(id)),
        everyday: everydayRules(options.everyday),
    };
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The rules for terms that are also everyday words, from `[{ text, word, before }]`: the term written as `text` and
 * followed by one of the words in `before` is the everyday word ("PiP install" is "pip install").
 */
function everydayRules(list) {
    const rules = [];

    for (const rule of Array.isArray(list) ? list : []) {
        const before = Array.isArray(rule?.before)
            ? rule.before.filter(
                  (word) => typeof word === "string" && /^[\p{L}\p{N}]+$/u.test(word),
              )
            : [];

        if (
            typeof rule?.text === "string" &&
            rule.text !== "" &&
            typeof rule.word === "string" &&
            rule.word !== "" &&
            before.length > 0
        ) {
            rules.push({
                pattern: new RegExp(
                    `(?<![\\p{L}\\p{N}_])${escapeRegExp(rule.text)}(?= (?:${before.join("|")})(?![\\p{L}\\p{N}_]))`,
                    "gu",
                ),
                word: rule.word,
            });
        }
    }

    return rules;
}

/** `text` with each term in its everyday use written as the everyday word, with a capital where a sentence starts. */
function everyday(bias, text) {
    let out = text;

    for (const { pattern, word } of bias.everyday) {
        out = out.replace(pattern, (_, at, whole) =>
            /^\s*$|[.?!]\s+$/.test(whole.slice(0, at))
                ? word[0].toUpperCase() + word.slice(1)
                : word,
        );
    }

    return out;
}

/**
 * The token biasing picks after `tokens`, given this step's logits and their best: `{ id, ahead }`, where `ahead`
 * holds the trie nodes that continue a new start, by token (for the lookahead), and is empty for a continuation, the
 * best itself, or a start that begins no longer term. A start that is a whole term but also begins a longer one
 * ("GitHub", "GitHub's") must pass the lookahead too: without it, "git diff" became "GitHub diff" in Hush Bench.
 */
function biasPick(bias, logits, bestId, bestVal, tokens) {
    const { root } = bias;
    const n = tokens.length;
    let id = bestId;
    let val = bestVal;
    let start = false;

    /** Take `candidate` when its logit is within its window of the best and its bonus lifts it above the pick. */
    const consider = (candidate, node, value, isStart) => {
        const logit = logits[candidate];

        if (
            logit >= bestVal - (node.plain ? bias.window : bias.confusableWindow) &&
            logit + value > val
        ) {
            val = logit + value;
            id = candidate;
            start = isStart;
        }
    };

    for (const candidate of bias.starts) {
        consider(candidate, root.get(candidate), bias.start, true);
    }

    // Each suffix of the tokens that is a path of the trie: the tokens that continue it.
    for (let from = Math.max(0, n - bias.depth); from < n; from++) {
        let children = root;

        for (let at = from; at < n && children !== undefined; at++) {
            children = children.get(tokens[at])?.next;
        }

        for (const [candidate, node] of children ?? NO_NODES) {
            consider(candidate, node, bias.continue, false);
        }
    }

    return { id, ahead: id !== bestId && start ? root.get(id).next : NO_NODES };
}

const NO_NODES = new Map();

/** Whether the step after a start can continue its term: a node of `ahead` close enough to that step's best logit. */
function continues(bias, logits, ahead) {
    let best = -Infinity;

    for (let i = 0; i < logits.length; i++) {
        if (logits[i] > best) {
            best = logits[i];
        }
    }

    for (const [id, node] of ahead) {
        if (
            logits[id] >=
            best - Math.min(bias.lookahead, node.plain ? Infinity : bias.confusableWindow)
        ) {
            return true;
        }
    }

    return false;
}

/**
 * For beam search: each token the term bias lifts after `tokens`, as `Map<id, { bonus, ahead }>`. As in `biasPick`, a
 * token counts only within its window of the best logit and when its bonus lifts it above the best; a token that is
 * both a start and a continuation keeps the larger bonus. `ahead` holds the trie nodes that continue a start (for the
 * lookahead at the next step), and is empty for a continuation.
 */
function biasBonuses(bias, logits, bestVal, tokens) {
    const { root } = bias;
    const n = tokens.length;
    const out = new Map();

    const consider = (candidate, node, value, ahead) => {
        const logit = logits[candidate];

        if (
            logit >= bestVal - (node.plain ? bias.window : bias.confusableWindow) &&
            logit + value > bestVal &&
            value > (out.get(candidate)?.bonus ?? 0)
        ) {
            out.set(candidate, { bonus: value, ahead });
        }
    };

    for (const candidate of bias.starts) {
        const node = root.get(candidate);

        consider(candidate, node, bias.start, node.next);
    }

    for (let from = Math.max(0, n - bias.depth); from < n; from++) {
        let children = root;

        for (let at = from; at < n && children !== undefined; at++) {
            children = children.get(tokens[at])?.next;
        }

        for (const [candidate, node] of children ?? NO_NODES) {
            consider(candidate, node, bias.continue, NO_NODES);
        }
    }

    return out;
}

/**
 * One beam-search step of `hypothesis` (`{ tokens, score, ahead, bonus }`) from its logits: its candidates
 * `{ id, score, ahead, bonus }`, for its best `k` tokens and the tokens the term bias lifts. A lifted token's
 * log-probability gets its bonus, up to 0, so the score stays at most 0 and the score over the length compares
 * hypotheses fairly; the other tokens keep their own. A hypothesis that ends in a term's start carries what the start's
 * bonus added (`bonus`) and the trie nodes that continue it (`ahead`): a child that does not continue the term, close
 * to the best as the lookahead of `continues` asks, gives that back, so its score is the model's own again.
 */
function expand(bias, hypothesis, logits, k) {
    const ids = new Int32Array(k).fill(-1);
    const values = new Float64Array(k).fill(-Infinity);

    for (let i = 0; i < logits.length; i++) {
        const value = logits[i];

        if (value > values[k - 1]) {
            let at = k - 1;

            while (at > 0 && value > values[at - 1]) {
                values[at] = values[at - 1];
                ids[at] = ids[at - 1];
                at--;
            }

            values[at] = value;
            ids[at] = i;
        }
    }

    const best = values[0];
    let sum = 0;

    for (let i = 0; i < logits.length; i++) {
        sum += Math.exp(logits[i] - best);
    }

    const logZ = best + Math.log(sum);
    const lifted = bias ? biasBonuses(bias, logits, best, hypothesis.tokens) : new Map();
    const candidates = [];

    const add = (id) => {
        const lift = lifted.get(id);
        const raw = logits[id] - logZ;
        const logProb = lift === undefined ? raw : Math.min(0, raw + lift.bonus);
        const node = hypothesis.ahead.get(id);
        const continued =
            node !== undefined &&
            logits[id] >=
                best - Math.min(bias.lookahead, node.plain ? Infinity : bias.confusableWindow);
        const start = lift !== undefined && lift.ahead.size > 0;

        candidates.push({
            id,
            score:
                hypothesis.score +
                logProb -
                (hypothesis.ahead.size > 0 && !continued ? hypothesis.bonus : 0),
            ahead: start ? lift.ahead : NO_NODES,
            bonus: start ? logProb - raw : 0,
        });
        lifted.delete(id);
    };

    for (let j = 0; j < k && ids[j] >= 0; j++) {
        add(ids[j]);
    }

    for (const id of [...lifted.keys()]) {
        add(id);
    }

    return candidates;
}

/** Dispose each tensor of a decoder step's output. */
function disposeStep(out) {
    for (const tensor of Object.values(out)) {
        dispose(tensor);
    }
}

/** Infer decoder KV dimensions from the merged decoder's input metadata so Tiny and Base both work. */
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

    encoderEmitsKv =
        Array.isArray(encoderSession?.outputNames) &&
        encoderSession.outputNames.includes("encoder_kv.0.key");

    laterStepFetches = ["logits"];

    for (let i = 0; i < numLayers; i++) {
        laterStepFetches.push(`present.${i}.decoder.key`, `present.${i}.decoder.value`);
    }

    noHiddenTensor = new ort.Tensor("float32", new Float32Array(0), [1, 0, numHeads * headDim]);
}

/**
 * Beam search over the decoder for the encoder's output `encOut` (`FINAL_BEAM`), on the slim graph or the legacy
 * merged one: each hypothesis runs its own step after its parent's keys and values, with batch 1, and gives its
 * candidates (`expand`). The end token counts only among the best `width` candidates of a step, and the search stops
 * once `width` hypotheses ended. A hypothesis that ends on a term's start it never continued gives back its bonus.
 * Returns the tokens of the best, or none when the end is the best first token.
 */
async function decodeBeam(encOut, maxTokens, bias, { width, lengthPenalty }) {
    const emptyKv = new ort.Tensor("float32", new Float32Array(0), [1, numHeads, 0, headDim]);
    /** The encoder's keys and values, the same for every hypothesis: on the legacy graph, from its first step. */
    const encoderKv = {};
    let hidden = encoderEmitsKv ? undefined : encOut.last_hidden_state;
    /** The outputs of the steps that hypotheses still read: `{ out, users }`. */
    const live = new Set();

    for (let i = 0; i < numLayers; i++) {
        encoderKv[`past_key_values.${i}.encoder.key`] = encoderEmitsKv
            ? encOut[`encoder_kv.${i}.key`]
            : emptyKv;
        encoderKv[`past_key_values.${i}.encoder.value`] = encoderEmitsKv
            ? encOut[`encoder_kv.${i}.value`]
            : emptyKv;
    }

    /** One decoder step: `id` after the decoder's keys and values of `from` (a step's outputs), or after none. */
    const run = async (id, from) => {
        const inputIds = new ort.Tensor("int64", BigInt64Array.from([BigInt(id)]), [1, 1]);
        const feeds = { input_ids: inputIds, ...encoderKv };

        for (let i = 0; i < numLayers; i++) {
            feeds[`past_key_values.${i}.decoder.key`] =
                from?.[`present.${i}.decoder.key`] ?? emptyKv;
            feeds[`past_key_values.${i}.decoder.value`] =
                from?.[`present.${i}.decoder.value`] ?? emptyKv;
        }

        try {
            if (encoderEmitsKv) {
                return await decoderSession.run(feeds);
            }

            if (hidden === undefined) {
                feeds.encoder_hidden_states = noHiddenTensor;
                feeds.use_cache_branch = trueTensor;

                return await decoderSession.run(feeds, laterStepFetches);
            }

            feeds.encoder_hidden_states = hidden;
            feeds.use_cache_branch = falseTensor;

            const out = await decoderSession.run(feeds);

            dispose(hidden);
            hidden = undefined;

            for (let i = 0; i < numLayers; i++) {
                for (const part of ["key", "value"]) {
                    encoderKv[`past_key_values.${i}.encoder.${part}`] =
                        out[`present.${i}.encoder.${part}`];
                    delete out[`present.${i}.encoder.${part}`];
                }
            }

            return out;
        } finally {
            dispose(inputIds);
        }
    };

    const release = (step) => {
        step.users -= 1;

        if (step.users <= 0 && live.delete(step)) {
            disposeStep(step.out);
        }
    };

    const norm = (score, length) => score / Math.pow(Math.max(1, length), lengthPenalty);
    const finished = [];
    /** Each hypothesis: its tokens, score, the step it continues from, and a start bonus its next step checks. */
    let active = [{ tokens: [], score: 0, from: undefined, ahead: NO_NODES, bonus: 0 }];

    try {
        for (let step = 0; step < maxTokens && active.length > 0; step++) {
            const candidates = [];

            for (const hypothesis of active) {
                const out = await run(
                    hypothesis.tokens.at(-1) ?? BOS_TOKEN_ID,
                    hypothesis.from?.out,
                );
                const made = { out, users: 0 };

                live.add(made);

                for (const candidate of expand(bias, hypothesis, out.logits.data, 2 * width)) {
                    candidates.push({ ...candidate, hypothesis, made });
                }

                // The step stays for the hypotheses that continue it: only its keys and values.
                dispose(out.logits);
                delete out.logits;
            }

            candidates.sort((a, b) => b.score - a.score);

            // The end as the best first token is a phrase with no words, as in greedy decoding: on babble or noise,
            // the other branches find a sure-sounding sentence that loops.
            if (step === 0 && candidates[0]?.id === EOS_TOKEN_ID) {
                return [];
            }

            const next = [];

            for (let rank = 0; rank < candidates.length && next.length < width; rank++) {
                const candidate = candidates[rank];
                const { tokens } = candidate.hypothesis;

                if (candidate.id === EOS_TOKEN_ID) {
                    if (rank < width) {
                        finished.push({ tokens, score: norm(candidate.score, tokens.length + 1) });
                    }

                    continue;
                }

                const grown = [...tokens, candidate.id];
                const trim = hasRepetitionLoop(grown);

                if (trim > 0) {
                    grown.length -= trim;
                    finished.push({
                        tokens: grown,
                        score: norm(candidate.score - candidate.bonus, step + 1),
                    });

                    continue;
                }

                candidate.made.users += 1;
                next.push({
                    tokens: grown,
                    score: candidate.score,
                    from: candidate.made,
                    ahead: candidate.ahead,
                    bonus: candidate.bonus,
                });
            }

            for (const hypothesis of active) {
                if (hypothesis.from !== undefined) {
                    release(hypothesis.from);
                }
            }

            for (const made of [...live]) {
                if (made.users === 0) {
                    release(made);
                }
            }

            active = next;

            if (finished.length >= width) {
                break;
            }
        }
    } finally {
        dispose(hidden);

        for (const made of live) {
            disposeStep(made.out);
        }

        for (const tensor of Object.values(encoderKv)) {
            if (tensor !== emptyKv) {
                dispose(tensor);
            }
        }

        dispose(emptyKv);
    }

    const pool =
        finished.length > 0
            ? finished
            : active.map(({ tokens, score, bonus }) => ({
                  tokens,
                  score: norm(score - bonus, tokens.length),
              }));
    let winner;

    for (const each of pool) {
        if (winner === undefined || each.score > winner.score) {
            winner = each;
        }
    }

    return winner?.tokens ?? [];
}

/**
 * Recognise one phrase; `bias` (from `createBias`) boosts the terms it holds, and `beam` (`FINAL_BEAM`) searches with
 * beam search: with neither, it decodes greedily.
 */
async function recognise(samples, bias, beam) {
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

    if (tdt !== undefined) {
        const heard = await tdt.recognise(samples, bias);

        return bias ? everyday(bias, heard) : heard;
    }

    const inputValues = new ort.Tensor("float32", samples, [1, samples.length]);
    let encOut;

    try {
        encOut = await encoderSession.run({ input_values: inputValues });
    } finally {
        // The samples belong to the caller.
        disposeKeepingData(inputValues);
    }

    const maxTokens = Math.min(
        MAX_DECODE_TOKENS,
        Math.max(MIN_DECODE_TOKENS, Math.ceil((samples.length / RATE) * DECODE_TOKENS_PER_SECOND)),
    );

    if (beam !== undefined && beam.width > 1) {
        const tokens = await decodeBeam(encOut, maxTokens, bias, beam);
        const text = tokens.length === 0 ? "" : tokenizer.decode(tokens).trim();

        return bias && text !== "" ? everyday(bias, text) : text;
    }

    const emptyKv = new ort.Tensor("float32", new Float32Array(0), [1, numHeads, 0, headDim]);
    const past = {};

    if (encoderEmitsKv) {
        // Slim unified path: the encoder emitted `encoder_kv.{i}.{key,value}` directly and the decoder has no `If`.
        for (let i = 0; i < numLayers; i++) {
            past[`past_key_values.${i}.decoder.key`] = emptyKv;
            past[`past_key_values.${i}.decoder.value`] = emptyKv;
            past[`past_key_values.${i}.encoder.key`] = encOut[`encoder_kv.${i}.key`];
            past[`past_key_values.${i}.encoder.value`] = encOut[`encoder_kv.${i}.value`];
        }

        const tokens = [];
        let nextId = BOS_TOKEN_ID;
        /** The decoder's output for `nextId`, when the lookahead of a term's start ran it already. */
        let ahead;

        /** One decoder step: `id` after the decoder's keys and values in `from` (each `present.*` output). */
        const run = async (id, from) => {
            const inputIds = new ort.Tensor("int64", BigInt64Array.from([BigInt(id)]), [1, 1]);
            const feeds = { input_ids: inputIds, ...past };

            if (from !== undefined) {
                for (let i = 0; i < numLayers; i++) {
                    feeds[`past_key_values.${i}.decoder.key`] = from[`present.${i}.decoder.key`];
                    feeds[`past_key_values.${i}.decoder.value`] =
                        from[`present.${i}.decoder.value`];
                }
            }

            try {
                return await decoderSession.run(feeds);
            } finally {
                dispose(inputIds);
            }
        };

        try {
            for (let step = 0; step < maxTokens; step++) {
                const out = ahead ?? (await run(nextId));

                ahead = undefined;

                const logits = out.logits.data;
                let bestId = 0;
                let bestVal = -Infinity;

                for (let i = 0; i < logits.length; i++) {
                    if (logits[i] > bestVal) {
                        bestVal = logits[i];
                        bestId = i;
                    }
                }

                if (bias) {
                    const pick = biasPick(bias, logits, bestId, bestVal, tokens);

                    if (pick.ahead.size === 0) {
                        bestId = pick.id;
                    } else {
                        let next;

                        try {
                            next = await run(pick.id, out);
                        } catch (error) {
                            // This step's output is in neither `past` nor `ahead` yet.
                            disposeStep(out);

                            throw error;
                        }

                        if (continues(bias, next.logits.data, pick.ahead)) {
                            ahead = next;
                            bestId = pick.id;
                        } else {
                            disposeStep(next);
                        }
                    }
                }

                dispose(out.logits);

                if (bestId === EOS_TOKEN_ID) {
                    for (let i = 0; i < numLayers; i++) {
                        dispose(out[`present.${i}.decoder.key`]);
                        dispose(out[`present.${i}.decoder.value`]);
                    }

                    break;
                }

                tokens.push(bestId);
                nextId = bestId;

                for (let i = 0; i < numLayers; i++) {
                    const dk = `past_key_values.${i}.decoder.key`;
                    const dv = `past_key_values.${i}.decoder.value`;

                    if (past[dk] !== emptyKv) {
                        dispose(past[dk]);
                    }

                    if (past[dv] !== emptyKv) {
                        dispose(past[dv]);
                    }

                    past[dk] = out[`present.${i}.decoder.key`];
                    past[dv] = out[`present.${i}.decoder.value`];
                }

                const trim = hasRepetitionLoop(tokens);

                if (trim > 0) {
                    tokens.length -= trim;
                    break;
                }
            }
        } finally {
            if (ahead !== undefined) {
                disposeStep(ahead);
            }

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

        const text = tokenizer.decode(tokens).trim();

        return bias ? everyday(bias, text) : text;
    }

    let hidden = encOut.last_hidden_state;

    for (let i = 0; i < numLayers; i++) {
        past[`past_key_values.${i}.decoder.key`] = emptyKv;
        past[`past_key_values.${i}.decoder.value`] = emptyKv;
        past[`past_key_values.${i}.encoder.key`] = emptyKv;
        past[`past_key_values.${i}.encoder.value`] = emptyKv;
    }

    const tokens = [];
    let nextId = BOS_TOKEN_ID;
    /** The decoder's output for `nextId`, when the lookahead of a term's start ran it already. */
    let ahead;

    /** The step after the first, for `id` after the keys and values in `from` (the outputs of step `step`). */
    const runAhead = async (id, from, step) => {
        const inputIds = new ort.Tensor("int64", BigInt64Array.from([BigInt(id)]), [1, 1]);
        const feeds = {
            input_ids: inputIds,
            encoder_hidden_states: noHiddenTensor,
            use_cache_branch: trueTensor,
            ...past,
        };

        for (let i = 0; i < numLayers; i++) {
            feeds[`past_key_values.${i}.decoder.key`] = from[`present.${i}.decoder.key`];
            feeds[`past_key_values.${i}.decoder.value`] = from[`present.${i}.decoder.value`];

            if (step === 0) {
                feeds[`past_key_values.${i}.encoder.key`] = from[`present.${i}.encoder.key`];
                feeds[`past_key_values.${i}.encoder.value`] = from[`present.${i}.encoder.value`];
            }
        }

        try {
            return await decoderSession.run(feeds, laterStepFetches);
        } finally {
            dispose(inputIds);
        }
    };

    try {
        for (let step = 0; step < maxTokens; step++) {
            let out = ahead;

            ahead = undefined;

            if (out === undefined) {
                const inputIds = new ort.Tensor(
                    "int64",
                    BigInt64Array.from([BigInt(nextId)]),
                    [1, 1],
                );

                try {
                    // The first step computes the encoder's keys and values from `hidden`; the later steps reuse
                    // them, so they get an empty `hidden` and fetch only the logits and the decoder's own keys and
                    // values.
                    const feeds = {
                        input_ids: inputIds,
                        encoder_hidden_states: step === 0 ? hidden : noHiddenTensor,
                        use_cache_branch: step === 0 ? falseTensor : trueTensor,
                        ...past,
                    };

                    out =
                        step === 0
                            ? await decoderSession.run(feeds)
                            : await decoderSession.run(feeds, laterStepFetches);
                } finally {
                    dispose(inputIds);
                }
            }

            if (step === 0) {
                dispose(hidden);
                hidden = undefined;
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

            if (bias) {
                const pick = biasPick(bias, logits, bestId, bestVal, tokens);

                if (pick.ahead.size === 0) {
                    bestId = pick.id;
                } else {
                    let next;

                    try {
                        next = await runAhead(pick.id, out, step);
                    } catch (error) {
                        // This step's output is in neither `past` nor `ahead` yet.
                        disposeStep(out);

                        throw error;
                    }

                    if (continues(bias, next.logits.data, pick.ahead)) {
                        ahead = next;
                        bestId = pick.id;
                    } else {
                        disposeStep(next);
                    }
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

        if (ahead !== undefined) {
            disposeStep(ahead);
        }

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

    const text = tokenizer.decode(tokens).trim();

    return bias ? everyday(bias, text) : text;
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
            // The frame stays in the pre-roll or the phrase.
            disposeKeepingData(x);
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

/**
 * One dictation: the voice detector, the audio of the phrase still coming, from sample `offset` of the stream, the
 * term bias it decodes with (none decodes greedily), and the beam search of its settled phrases (none decodes them
 * greedily too).
 */
class Listening {
    constructor(bias, beam) {
        this.bias = bias;
        this.beam = beam;
    }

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
            this.partial = await recognise(this.phrase, this.bias);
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

            const text = await recognise(segment.samples, this.bias, this.beam);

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

/** Lazy SHA-256: pre-optimized v0.3.1 bundles never touch the cache, avoiding `node:crypto`'s ~10 MB RSS overhead. */
function sha256(data) {
    return require("node:crypto").createHash("sha256").update(data).digest("hex");
}

/** A short name for what a cached file was made from: when any part changes, the file is made again. */
function cacheKey(parts) {
    return sha256(JSON.stringify(parts)).slice(0, 16);
}

/** What identifies a model file: its SHA-256 from the manifest when the size there matches, else its own. */
function sourceKey(name, manifest) {
    const path = join(model, name);
    const { size, mtimeMs } = statSync(path);
    const entry = manifest?.files?.[name];
    const hash =
        entry?.bytes === size && typeof entry.sha256 === "string"
            ? entry.sha256
            : sha256(readFileSync(path));

    return { name, sha256: hash, size, mtimeMs };
}

/** Put a finished file in its place in one step, so that an engine reading it never sees half of it. */
function settle(temp, path) {
    const fd = openSync(temp, "r+");

    try {
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }

    try {
        renameSync(temp, path);
    } catch (error) {
        try {
            unlinkSync(temp);
        } catch {
            // Gone already.
        }

        // Another engine can have put the same file there first (Windows refuses to replace a file in use).
        try {
            statSync(path);
        } catch {
            throw error;
        }
    }
}

/** Remove the cached files of `stem` other than `keep`: those of an older model or runtime, and stale temporary ones. */
function prune(stem, keep) {
    for (const name of readdirSync(cacheDir)) {
        if (!name.startsWith(`${stem}.`) || name === keep) {
            continue;
        }

        try {
            if (
                name.includes(".tmp-") &&
                Date.now() - statSync(join(cacheDir, name)).mtimeMs < STALE_TEMP_MS
            ) {
                continue;
            }

            unlinkSync(join(cacheDir, name));
        } catch {
            // Gone already, or in use: the next start tries again.
        }
    }
}

/**
 * Load one model. Pre-optimized bundles (`manifest.preoptimized === true`) load straight from disk with optimization
 * disabled. Otherwise, the first time on a machine, the runtime optimizes its graph and writes the result to the cache;
 * each later start loads that file with no optimization. When the cache cannot be used, the model loads optimized in
 * memory at each load.
 */
async function loadModel(name, options, version, manifest) {
    const source = join(model, name);

    if (manifest?.preoptimized === true) {
        return ort.InferenceSession.create(source, {
            ...options,
            graphOptimizationLevel: "disabled",
        });
    }

    const stem = basename(name, ".onnx");

    try {
        const key = cacheKey({
            source: sourceKey(name, manifest),
            runtime: version,
            level: CACHE_OPTIMIZATION,
            platform: process.platform,
            arch: process.arch,
        });
        const cached = join(cacheDir, `${stem}.${key}.onnx`);

        try {
            statSync(cached);
        } catch {
            const temp = join(cacheDir, `${stem}.${key}.tmp-${process.pid}-${Date.now()}.onnx`);

            try {
                const session = await ort.InferenceSession.create(source, {
                    ...options,
                    graphOptimizationLevel: CACHE_OPTIMIZATION,
                    optimizedModelFilePath: temp,
                });

                await session.release();
                settle(temp, cached);
            } catch (error) {
                try {
                    unlinkSync(temp);
                } catch {
                    // Never written.
                }

                throw error;
            }
        }

        try {
            const session = await ort.InferenceSession.create(cached, {
                ...options,
                graphOptimizationLevel: "disabled",
            });

            prune(stem, basename(cached));

            return session;
        } catch (error) {
            // A damaged file is made again at the next start.
            unlinkSync(cached);

            throw error;
        }
    } catch {
        return ort.InferenceSession.create(source, { ...options, graphOptimizationLevel: "all" });
    }
}

/** The tokenizer's table: read straight from `vocab.json` when present, else cached from legacy `tokenizer.json`. */
function loadTokenizer(manifest) {
    const vocabPath = join(model, "vocab.json");

    if (existsSync(vocabPath)) {
        return createTokenizer(vocabTable(vocabPath));
    }

    const source = join(model, "tokenizer.json");
    let cached;

    try {
        cached = join(
            cacheDir,
            `tokenizer.${cacheKey({ source: sourceKey("tokenizer.json", manifest), table: TABLE_FORMAT })}.json`,
        );

        const table = JSON.parse(readFileSync(cached, "utf8"));

        if (
            Array.isArray(table.pieces) &&
            Array.isArray(table.specialIds) &&
            Array.isArray(table.bytes)
        ) {
            return createTokenizer(table);
        }
    } catch {
        // Not made yet, or unreadable: made again below.
    }

    const table = tokenizerTable(source);

    if (cached !== undefined) {
        const temp = `${cached}.tmp-${process.pid}-${Date.now()}`;

        try {
            writeFileSync(temp, JSON.stringify(table), { mode: 0o600 });
            settle(temp, cached);
            prune("tokenizer", basename(cached));
        } catch {
            // The table works from memory this time.
        }
    }

    return createTokenizer(table);
}

/**
 * The term bias of `terms.json` for this model's tokenizer: each term whose token ids it decodes to the term's text (a
 * model with another vocabulary decodes them to other text, so its terms are left out). None when no term is left, or
 * the file cannot be read: dictation then decodes greedily.
 */
function loadTermBias(path, decoder) {
    try {
        const raw = JSON.parse(readFileSync(path, "utf8"));

        if (raw?.version !== 1 || !Array.isArray(raw.terms) || !Array.isArray(raw.startIds)) {
            return undefined;
        }

        const terms = raw.terms.filter(
            (term) =>
                typeof term?.text === "string" &&
                Array.isArray(term.ids) &&
                term.ids.length > 0 &&
                term.ids.every((id) => Number.isInteger(id) && id >= 0) &&
                decoder.decode(term.ids) === term.text,
        );

        return terms.length > 0
            ? createBias(
                  terms,
                  raw.startIds.filter((id) => Number.isInteger(id)),
                  { everyday: raw.everyday },
              )
            : undefined;
    } catch {
        return undefined;
    }
}

function readManifest() {
    try {
        return JSON.parse(readFileSync(join(model, "manifest.json"), "utf8"));
    } catch {
        return undefined;
    }
}

async function init() {
    try {
        const req = createRequire(join(runtime, "package.json"));

        ort = req("onnxruntime-node");

        const manifest = readManifest();
        const slimGraph = manifest?.slimGraph === true;
        const needsCache =
            manifest?.preoptimized !== true ||
            (manifest?.arch !== "nemo-tdt" && !existsSync(join(model, "vocab.json")));
        let version = "unknown";

        if (needsCache) {
            try {
                version = req("onnxruntime-node/package.json").version ?? version;
            } catch {
                // Without a version, an update of the runtime is not seen: the model file's key still is.
            }

            try {
                mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
            } catch {
                // Each model then loads without the cache.
            }
        }

        const threads = Number(process.env.HUSH_THREADS) || 4;
        // The voice detector and the encoder use no memory arena: an arena keeps the most each one ever used, and
        // their buffers grow with the length of the audio. With the slim graph (zero-If, chunked proj_out), turning
        // off the decoder's arena and memory pattern is both smaller and faster; the legacy merged decoder keeps them.
        const vadOptions = {
            executionProviders: ["cpu"],
            intraOpNumThreads: 1,
            interOpNumThreads: 1,
            enableCpuMemArena: false,
        };
        const encoderOptions = {
            executionProviders: ["cpu"],
            intraOpNumThreads: threads,
            interOpNumThreads: 1,
            enableCpuMemArena: false,
            enableMemPattern: false,
        };
        const decoderOptions = {
            executionProviders: ["cpu"],
            intraOpNumThreads: threads,
            interOpNumThreads: 1,
            ...(slimGraph ? { enableCpuMemArena: false, enableMemPattern: false } : {}),
        };

        // One after another: the peaks of memory of the loads do not add up.
        vadSession = await loadModel("silero_vad.onnx", vadOptions, version, manifest);

        if (manifest?.arch === "nemo-tdt") {
            tdt = await require("./tdt.cjs").loadTdt({
                ort,
                model,
                manifest,
                threads,
                load: (name, options) => loadModel(name, options, version, manifest),
            });
            // `terms.json` is English-only; leave Multilingual un-biased so it does not skew other languages.
            termBias =
                manifest?.tier === "multilingual"
                    ? undefined
                    : tdt.loadTermBias(join(__dirname, "terms.json"), everydayRules);
        } else {
            encoderSession = await loadModel(
                "encoder_model_quantized.onnx",
                encoderOptions,
                version,
                manifest,
            );
            decoderSession = await loadModel(
                "decoder_model_merged_quantized.onnx",
                decoderOptions,
                version,
                manifest,
            );
            readDecoderShape(decoderSession);
            tokenizer = loadTokenizer(manifest);
            termBias = loadTermBias(join(__dirname, "terms.json"), tokenizer);
            falseTensor = new ort.Tensor("bool", [false], [1]);
            trueTensor = new ort.Tensor("bool", [true], [1]);
        }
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
                streams.set(
                    request.stream,
                    new Listening(
                        request.bias === false ? undefined : termBias,
                        request.beam === false ? undefined : FINAL_BEAM,
                    ),
                );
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

if (require.main === module) {
    void init();
}

module.exports = {
    biasBonuses,
    expand,
    biasPick,
    everyday,
    continues,
    createBias,
    createTokenizer,
    loadTermBias,
    vocabTable,
};
