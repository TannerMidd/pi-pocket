// Hush's Accurate tier (`tdt.cjs`, NVIDIA Parakeet TDT): the SentencePiece BPE encoder that writes in-house terms in
// the model's vocabulary, the term bonus and what it gives back, the NeMo log-mel front end, and the greedy and beam
// decoders on a stand-in for `onnxruntime-node` (`hush-fake.ts`), so the test downloads nothing.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { FAKE_TDT_VOCAB, fakeRuntime } from "./hush-fake.ts";

const require = createRequire(import.meta.url);
const tdt = require("../src/server/extensions/hush/tdt.cjs");
const terms = join(import.meta.dirname, "..", "src", "server", "extensions", "hush", "terms.json");
const scratch = mkdtempSync(join(tmpdir(), "hush-tdt-"));

after(() => rmSync(scratch, { recursive: true, force: true }));

/** A small vocabulary in the shape of Parakeet's: the merged pieces first, by rank, then characters, the blank last. */
const vocab = tdt.createVocab([
    "<unk>",
    "▁t",
    "he",
    "▁the",
    "▁N",
    "on",
    "▁P",
    "▁",
    "t",
    "h",
    "e",
    "N",
    "o",
    "n",
    "P",
    "i",
    "'",
    "s",
    "<blk>",
]);
const ids = (...pieces: string[]) => pieces.map((piece) => vocab.pieces.indexOf(piece));

test("BPE merges the best-ranked pair first, the leftmost on a tie, as SentencePiece does", () => {
    assert.deepEqual(vocab.encode("the"), ids("▁the"));
    assert.deepEqual(vocab.encode("Neon"), ids("▁N", "e", "on"));
    assert.deepEqual(vocab.encode("Pi's"), ids("▁P", "i", "'", "s"));
    assert.deepEqual(vocab.encode("  the  Neon "), ids("▁the", "▁N", "e", "on"));
    assert.equal(vocab.encode("thé"), undefined, "a character the vocabulary has not got");
    assert.equal(vocab.decode(vocab.encode("the Neon")), "the Neon");
    assert.equal(vocab.decode([vocab.blank, ...ids("▁the", "<unk>", "▁", "▁N")]), "the N");
});

test("a term's tokens get their bonus; a term left unfinished gives it back; one that ends keeps it", () => {
    const trie = tdt.createTermTrie(
        [
            { ids: ids("▁N", "e", "on") },
            { ids: ids("▁P", "i"), confusable: true },
            { ids: ids("▁P", "i", "'", "s"), confusable: true },
        ],
        vocab.pieces,
        { plain: 2, confusable: 1 },
    );

    const walk = (tokens: number[]) => {
        let state = { node: trie.root, held: 0, safe: 0 };
        const bonuses: number[] = [];

        for (const id of tokens) {
            const next = tdt.advanceTerm(trie, state.node, state.held, id, state.safe);

            bonuses.push(next.bonus);
            state = next;
        }

        return { bonuses, state };
    };

    // "Neon the": each token of the term gets 2, and "▁the" begins a word, so the finished term keeps them.
    let run = walk(ids("▁N", "e", "on", "▁the"));

    assert.deepEqual(run.bonuses, [2, 2, 2, 0]);
    assert.equal(run.state.held, 0);

    // "N e t": the term breaks off, so its 4 come back.
    run = walk(ids("▁N", "e", "t"));
    assert.deepEqual(run.bonuses, [2, 2, -4]);

    // A confusable term gets 1 a token, and goes on to its longer form ("Pi" then "Pi's").
    run = walk(ids("▁P", "i", "'", "s", "▁the"));
    assert.deepEqual(run.bonuses, [1, 1, 1, 1, 0]);

    // "Pi" then a letter that is not in a term: the word is longer than the term, so it gives its 2 back.
    run = walk(ids("▁P", "i", "e"));
    assert.deepEqual(run.bonuses, [1, 1, -2]);

    // A term at the end of the phrase holds what it got: the decoder keeps a finished term's bonus.
    run = walk(ids("▁the", "▁N", "e", "on"));
    assert.equal(run.state.node.end, true);
});

test("the NeMo front end gives one frame per 10 ms, each band normalized over the frames the audio fills", () => {
    const mel = tdt.createMel(128);
    const samples = Float32Array.from({ length: 16_000 }, (_, i) =>
        Math.sin((2 * Math.PI * 440 * i) / 16_000),
    );
    const { features, frames, valid } = mel(samples) as {
        features: Float32Array;
        frames: number;
        valid: number;
    };

    assert.equal(valid, 100);
    assert.equal(frames, 101);
    assert.equal(features.length, 128 * 101);

    for (const band of [0, 40, 127]) {
        const row: Float32Array = features.subarray(band * frames, band * frames + valid);
        const mean: number = row.reduce((sum, value) => sum + value, 0) / valid;
        const sd = Math.sqrt(
            row.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (valid - 1),
        );

        assert.ok(Math.abs(mean) < 1e-4, `band ${band} mean ${mean}`);
        assert.ok(sd < 1 + 1e-3, `band ${band} sd ${sd}`);
        assert.equal(features[band * frames + valid], 0, "the frame past the audio is 0");
    }
});

test("the decoder: greedy and beam agree on a clear phrase; a close term wins only with the bias", async () => {
    const runtime = join(scratch, "runtime");
    const model = join(scratch, "model");

    fakeRuntime(runtime);
    mkdirSync(model, { recursive: true });
    writeFileSync(join(model, "vocab.txt"), FAKE_TDT_VOCAB);

    const ort = createRequire(join(runtime, "package.json"))("onnxruntime-node");
    const loaded = await tdt.loadTdt({
        ort,
        model,
        manifest: { arch: "nemo-tdt", featuresSize: 128 },
        threads: 1,
        load: (name: string) => ort.InferenceSession.create(join(model, name)),
    });
    const bias = loaded.loadTermBias(terms, () => []);
    const loud = (seconds: number) => new Float32Array(16_000 * seconds).fill(0.5);

    assert.ok(bias, "terms.json's Neon is written in this vocabulary");
    assert.equal(tdt.MAX_PHRASE_SECONDS, 20);
    assert.equal(await loaded.recognise(loud(2), undefined, 1), "zyzzyva zyzzyva");
    assert.equal(await loaded.recognise(loud(2), undefined, 4), "zyzzyva zyzzyva");
    assert.equal(loaded.durations, 5);

    try {
        process.env.HUSH_FAKE_TERM = "near";
        assert.equal(await loaded.recognise(loud(1), undefined), "zyzzyva");
        assert.equal(await loaded.recognise(loud(1), bias), "Neon");
        process.env.HUSH_FAKE_TERM = "far";
        assert.equal(
            await loaded.recognise(loud(1), bias),
            "zyzzyva",
            "a term far behind stays out",
        );
    } finally {
        delete process.env.HUSH_FAKE_TERM;
    }
});

test("a bias file that cannot be read, or names no term this vocabulary writes, leaves the decoder without one", async () => {
    const model = join(scratch, "model");
    const runtime = join(scratch, "runtime");
    const ort = createRequire(join(runtime, "package.json"))("onnxruntime-node");
    const loaded = await tdt.loadTdt({
        ort,
        model,
        manifest: { arch: "nemo-tdt" },
        threads: 1,
        load: (name: string) => ort.InferenceSession.create(join(model, name)),
    });
    const none = join(scratch, "none.json");

    writeFileSync(none, JSON.stringify({ version: 1, terms: [{ text: "Grüße", ids: [1] }] }));
    assert.equal(
        loaded.loadTermBias(none, () => []),
        undefined,
    );
    assert.equal(
        loaded.loadTermBias(join(scratch, "missing.json"), () => []),
        undefined,
    );
});

test("an everyday-word term on a longer term's path keeps only its own bonus", () => {
    const trie = tdt.createTermTrie(
        [{ ids: ids("▁P", "i"), confusable: true }, { ids: ids("▁P", "i", "▁the") }],
        vocab.pieces,
        { plain: 2, confusable: 1 },
    );

    const walk = (tokens: number[]) => {
        let state = { node: trie.root, held: 0, safe: 0, bonus: 0 };
        let total = 0;

        for (const id of tokens) {
            state = tdt.advanceTerm(trie, state.node, state.held, id, state.safe);
            total += state.bonus;
        }

        return total;
    };

    // "Pi" gets 2 a token on the plain path of "Pi the", but keeps 1 a token when it ends there: 2 in all.
    assert.equal(walk(ids("▁P", "i", "▁N")), 2);
    assert.equal(walk(ids("▁P", "i", "▁the")), 6, "the plain term keeps all of its own");
    assert.equal(walk(ids("▁P", "i", "▁the", "s")), 2, "a word longer than it: Pi keeps its own");
});

/** A one-frame-at-a-time Parakeet stand-in whose joint gives each frame the same `row` of logits. */
async function standIn(row: number[], frames = 2) {
    const ort = createRequire(join(scratch, "runtime", "package.json"))("onnxruntime-node");
    const sessions: Record<string, unknown> = {
        "encoder-model.int4.onnx": {
            run: async () => ({
                outputs: new ort.Tensor("float32", new Float32Array(frames), [1, 1, frames]),
                encoded_lengths: new ort.Tensor("int64", BigInt64Array.from([BigInt(frames)]), [1]),
            }),
        },
        "decoder_joint-model.int8.onnx": {
            inputMetadata: [{ name: "input_states_1", shape: [2, "batch", 1] }],
            run: async (feeds: { targets: { dims: number[] } }) => {
                const n = feeds.targets.dims[0]!;
                const state = () => new ort.Tensor("float32", new Float32Array(2 * n), [2, n, 1]);

                return {
                    outputs: new ort.Tensor(
                        "float32",
                        Float32Array.from(
                            { length: n * row.length },
                            (_, i) => row[i % row.length]!,
                        ),
                        [n, 1, 1, row.length],
                    ),
                    output_states_1: state(),
                    output_states_2: state(),
                };
            },
        },
    };

    return tdt.loadTdt({
        ort,
        model: join(scratch, "model"),
        manifest: { featuresSize: 128 },
        threads: 1,
        load: async (name: string) => sessions[name],
    });
}

test("a blank's duration 0 counts as 1, so a blank that leads stays a blank in the beam too", async () => {
    // Tokens: "▁zyzz" 0, the blank 2 ahead; durations: 0 far ahead of the rest, as on a frame of silence.
    const row = Array.from({ length: 11 }, () => -10);

    row[1] = 0;
    row[10] = 2;

    const loaded = await standIn([...row, 10, 0, 0, 0, 0]);

    assert.equal(await loaded.recognise(new Float32Array(16_000).fill(0.5), undefined, 1), "");
    assert.equal(await loaded.recognise(new Float32Array(16_000).fill(0.5), undefined, 4), "");
});

test("a short phrase the model is unsure of, or one of fillers only, is dropped", async () => {
    // "▁zyzz" and the blank level: each "▁zyzz" has a log-probability of about -0.7, below the floor of -0.5.
    const row = Array.from({ length: 11 }, () => -10);

    row[1] = 0;
    row[10] = 0;

    const loaded = await standIn([...row, 0, 10, 0, 0, 0], 2);

    assert.equal(await loaded.recognise(new Float32Array(16_000).fill(0.5), undefined, 1), "");
    assert.ok(loaded.last.tokens > 0 && loaded.last.heard / loaded.last.tokens < -0.5);
});

test("a phrase of fillers only is dropped, word by word, and quickly", async () => {
    const fillers = tdt.createVocab(["<unk>", "▁Mm", "-hmm", ".", "▁Uh", "▁Ohm", "▁m", "<blk>"]);

    // Through the decoder's text: the same rule as recognise() applies.
    assert.equal(tdt.fillersOnly(fillers.decode([1, 2, 3, 4])), true);
    assert.equal(tdt.fillersOnly("Ohm."), false, "a word is not two fillers glued");
    assert.equal(tdt.fillersOnly("Um, I think"), false);
    assert.equal(tdt.fillersOnly(""), false);

    const started = performance.now();

    assert.equal(tdt.fillersOnly(`${"m".repeat(5000)}x`), false);
    assert.ok(performance.now() - started < 100, "no backtracking on a long run");
});

test("larger multilingual vocabularies (8,193 pieces) skip control tokens and decode/encode non-English text", async () => {
    // Shape of Parakeet TDT 0.6B v3's 8,193-piece SentencePiece vocabulary, with real pieces from its vocab.txt.
    const pieces = Array.from({ length: 8193 }, (_, id) => `x${id}`);

    pieces[0] = "<unk>";
    pieces[1] = "<|nospeech|>";
    pieces[2] = "<pad>";
    pieces[3] = "<|endoftext|>";
    pieces[4] = "<|startoftranscript|>";
    pieces[244] = "<|spltoken0|>";
    pieces[289] = "on";
    pieces[298] = "▁c";
    pieces[324] = "ol";
    pieces[344] = "ur";
    pieces[373] = "▁P";
    pieces[426] = "▁B";
    pieces[791] = "jo";
    pieces[931] = "pa";
    pieces[1105] = "▁Es";
    pieces[1389] = "af";
    pieces[1508] = "▁Ε";
    pieces[1625] = "▁Po";
    pieces[1927] = "λλά";
    pieces[3142] = "cket";
    pieces[3451] = "δα";
    pieces[3504] = "вет";
    pieces[3847] = "▁Gr";
    pieces[6665] = "▁При";
    pieces[7864] = "e";
    pieces[7866] = "i";
    pieces[7906] = "é";
    pieces[7965] = "ü";
    pieces[8054] = "ß";
    pieces[8066] = "ñ";
    // Base characters for BPE encoding tests of French/German/English pieces.
    pieces[8100] = "▁";
    pieces[8101] = "B";
    pieces[8102] = "o";
    pieces[8103] = "n";
    pieces[8104] = "j";
    pieces[8105] = "u";
    pieces[8106] = "r";
    pieces[8107] = "c";
    pieces[8108] = "a";
    pieces[8109] = "f";
    pieces[8192] = "<blk>";

    const dir = join(scratch, "v3-vocab");

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, "vocab.txt"),
        `${pieces.map((piece, id) => `${piece} ${id}`).join("\n")}\n`,
    );

    const v3 = tdt.readVocab(join(dir, "vocab.txt"));

    assert.equal(v3.pieces.length, 8193);
    assert.equal(v3.blank, 8192);
    assert.equal(
        v3.decode([4, 1, 426, 289, 791, 344, 2, 298, 1389, 7906, 244, 3, 8192]),
        "Bonjour café",
        "control tokens are stripped while accented Latin pieces decode cleanly",
    );
    assert.equal(
        v3.decode([3847, 7965, 8054, 7864, 1105, 931, 8066, 324, 6665, 3504, 1508, 1927, 3451]),
        "Grüße Español Привет Ελλάδα",
    );
    assert.deepEqual(v3.encode("café"), [298, 1389, 7906]);
    assert.equal(v3.decode(v3.encode("café")), "café");

    // Verify greedy and beam decoding over an 8,193-token + 5-duration joint output with encoder-model.int8.onnx.
    const ort = createRequire(join(scratch, "runtime", "package.json"))("onnxruntime-node");
    const loadedFiles: string[] = [];
    const width = v3.pieces.length + 5;
    const sequence = [426, 289, 791, 344];
    const sessions: Record<string, unknown> = {
        "encoder-model.int8.onnx": {
            run: async () => ({
                outputs: new ort.Tensor(
                    "float32",
                    Float32Array.from({ length: sequence.length }, (_, i) => i),
                    [1, 1, sequence.length],
                ),
                encoded_lengths: new ort.Tensor(
                    "int64",
                    BigInt64Array.from([BigInt(sequence.length)]),
                    [1],
                ),
            }),
        },
        "decoder_joint-model.int8.onnx": {
            inputMetadata: [{ name: "input_states_1", shape: [2, "batch", 1] }],
            run: async (feeds: {
                encoder_outputs: { data: Float32Array };
                targets: { dims: number[] };
            }) => {
                const n = feeds.targets.dims[0]!;
                const logits = new Float32Array(n * width).fill(-10);

                for (let b = 0; b < n; b++) {
                    const frameIndex = Math.round(feeds.encoder_outputs.data[b]!);
                    const row = b * width;

                    logits[row + sequence[frameIndex]!] = 10;
                    logits[row + v3.pieces.length + 1] = 10;
                }

                const state = () => new ort.Tensor("float32", new Float32Array(2 * n), [2, n, 1]);

                return {
                    outputs: new ort.Tensor("float32", logits, [n, 1, 1, width]),
                    output_states_1: state(),
                    output_states_2: state(),
                };
            },
        },
    };
    const loaded = await tdt.loadTdt({
        ort,
        model: dir,
        manifest: {
            arch: "nemo-tdt",
            tier: "multilingual",
            featuresSize: 128,
            files: { "encoder-model.int8.onnx": { bytes: 1, sha256: "0".repeat(64) } },
        },
        threads: 1,
        load: async (name: string) => {
            loadedFiles.push(name);

            return sessions[name];
        },
    });

    assert.deepEqual(loadedFiles, ["encoder-model.int8.onnx", "decoder_joint-model.int8.onnx"]);
    assert.equal(
        await loaded.recognise(new Float32Array(16_000).fill(0.5), undefined, 1),
        "Bonjour",
    );
    assert.equal(
        await loaded.recognise(new Float32Array(16_000).fill(0.5), undefined, 4),
        "Bonjour",
    );
    assert.equal(loaded.durations, 5);
});

test("resolveEncoderFile chooses int8 or int4 from manifest.files, disk fallback, or default", () => {
    const int8Dir = join(scratch, "enc-int8");

    mkdirSync(int8Dir, { recursive: true });
    writeFileSync(join(int8Dir, "encoder-model.int8.onnx"), "");

    assert.equal(
        tdt.resolveEncoderFile(scratch, { files: { "encoder-model.int8.onnx": {} } }),
        "encoder-model.int8.onnx",
    );
    assert.equal(
        tdt.resolveEncoderFile(int8Dir, { files: { "encoder-model.int4.onnx": {} } }),
        "encoder-model.int4.onnx",
    );
    assert.equal(tdt.resolveEncoderFile(int8Dir, undefined), "encoder-model.int8.onnx");
    assert.equal(tdt.resolveEncoderFile(scratch, undefined), "encoder-model.int4.onnx");
});

test("Multilingual keeps short words like German Er that the English filler filter drops on Accurate", async () => {
    const dir = join(scratch, "er-vocab");

    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "vocab.txt"), "<unk> 0\n▁Er 1\n<blk> 2\n");

    const ort = createRequire(join(scratch, "runtime", "package.json"))("onnxruntime-node");
    const row = [-10, 10, -10, -10, 10, -10, -10, -10];
    const makeSessions = (encoderFile: string): Record<string, unknown> => ({
        [encoderFile]: {
            run: async () => ({
                outputs: new ort.Tensor("float32", new Float32Array(1), [1, 1, 1]),
                encoded_lengths: new ort.Tensor("int64", BigInt64Array.from([1n]), [1]),
            }),
        },
        "decoder_joint-model.int8.onnx": {
            inputMetadata: [{ name: "input_states_1", shape: [2, "batch", 1] }],
            run: async (feeds: { targets: { dims: number[] } }) => {
                const n = feeds.targets.dims[0]!;
                const state = () => new ort.Tensor("float32", new Float32Array(2 * n), [2, n, 1]);

                return {
                    outputs: new ort.Tensor(
                        "float32",
                        Float32Array.from(
                            { length: n * row.length },
                            (_, i) => row[i % row.length]!,
                        ),
                        [n, 1, 1, row.length],
                    ),
                    output_states_1: state(),
                    output_states_2: state(),
                };
            },
        },
    });
    const multilingual = await tdt.loadTdt({
        ort,
        model: dir,
        manifest: {
            arch: "nemo-tdt",
            tier: "multilingual",
            featuresSize: 128,
            files: { "encoder-model.int8.onnx": { bytes: 1, sha256: "0".repeat(64) } },
        },
        threads: 1,
        load: async (name: string) => makeSessions("encoder-model.int8.onnx")[name],
    });
    const accurate = await tdt.loadTdt({
        ort,
        model: dir,
        manifest: {
            arch: "nemo-tdt",
            tier: "accurate",
            featuresSize: 128,
            files: { "encoder-model.int4.onnx": { bytes: 1, sha256: "0".repeat(64) } },
        },
        threads: 1,
        load: async (name: string) => makeSessions("encoder-model.int4.onnx")[name],
    });
    const loud = new Float32Array(16_000).fill(0.5);

    assert.equal(await multilingual.recognise(loud, undefined, 1), "Er");
    assert.equal(await multilingual.recognise(loud, undefined, 4), "Er");
    assert.equal(await accurate.recognise(loud, undefined, 1), "");
    assert.equal(await accurate.recognise(loud, undefined, 4), "");
});
