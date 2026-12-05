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
        let state = { node: trie.root, held: 0 };
        const bonuses: number[] = [];

        for (const id of tokens) {
            const next = tdt.advanceTerm(trie, state.node, state.held, id);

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
