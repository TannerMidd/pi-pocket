// Hush's beam search for settled phrases: the bonuses the term bias gives inside the beam (`biasBonuses`), and both
// decoder paths of the real engine process with a stand-in for `onnxruntime-node` (`hush-fake.ts`): a settled phrase
// is searched with the beam unless the dictation opened with `beam: false`, partials stay greedy, and the term bias
// still works inside the beam.
import { root } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fakeEngine } from "./hush-fake.ts";

type Node = { next: Map<number, Node>; plain: boolean };
type Bias = { root: Map<number, Node> };
type Term = { ids: number[]; confusable?: boolean };
type Hypothesis = { tokens: number[]; score: number; ahead: Map<number, Node>; bonus: number };
type Candidate = { id: number; score: number; ahead: Map<number, Node>; bonus: number };

const engine = join("src", "server", "extensions", "hush", "engine.cjs");
const { biasBonuses, createBias, expand } = createRequire(import.meta.url)(`../${engine}`) as {
    biasBonuses: (
        bias: Bias,
        logits: Float32Array,
        bestVal: number,
        tokens: number[],
    ) => Map<number, { bonus: number; ahead: Map<number, Node> }>;
    createBias: (terms: Term[], startIds: number[]) => Bias;
    expand: (
        bias: Bias | undefined,
        hypothesis: Hypothesis,
        logits: Float32Array,
        k: number,
    ) => Candidate[];
};

/** Logits of 40 tokens, 0 but for `values` (id to logit). */
function logits(values: Record<number, number>): Float32Array {
    const out = new Float32Array(40);

    for (const [id, value] of Object.entries(values)) {
        out[Number(id)] = value;
    }

    return out;
}

/** The bonuses after `tokens`, as `[id, bonus, ids ahead]`, with the best of `values` as the best logit. */
function bonuses(bias: Bias, values: Record<number, number>, tokens: number[] = []) {
    const out = logits(values);

    return [...biasBonuses(bias, out, Math.max(...out), tokens)].map(([id, lift]) => [
        id,
        lift.bonus,
        [...lift.ahead.keys()],
    ]);
}

/** The log-probability of each of `values` (the rest of 40 logits at 0). */
function logSoftmax(values: Record<number, number>): Record<number, number> {
    const out = logits(values);
    const logZ = Math.log(out.reduce((sum, value) => sum + Math.exp(value), 0));

    return Object.fromEntries(Object.keys(values).map((id) => [id, out[Number(id)]! - logZ]));
}

const close = (actual: number, expected: number, what: string) =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);

// Terms: 20 21 22 ("Pi Pocket"), 30 31 ("Neon", an everyday word too), and 21 ("Pocket" alone).
const bias = createBias(
    [{ ids: [20, 21, 22] }, { ids: [30, 31], confusable: true }, { ids: [21] }],
    [20, 21, 30],
);
const start = (): Hypothesis => ({ tokens: [], score: 0, ahead: new Map(), bonus: 0 });

test("inside the beam, a start is lifted only when its bonus takes it past the best, as in greedy decoding", () => {
    // "Pi" and "Neon" 1 below the best: both lifted, with the tokens that continue them.
    assert.deepEqual(bonuses(bias, { 5: 10, 20: 9, 30: 9 }), [
        [20, 1.5, [21]],
        [30, 1.5, [31]],
    ]);
    // 2 below: within the window, but the start bonus does not take them past the best.
    assert.deepEqual(bonuses(bias, { 5: 10, 20: 8, 30: 8 }), []);
});

test("inside the beam, a continuation gets the continue bonus and no lookahead, and wins over a start", () => {
    // After "Pi", "Pocket" both continues "Pi Pocket" and starts the term "Pocket": the larger bonus stays.
    assert.deepEqual(bonuses(bias, { 5: 10, 21: 8 }, [20]), [[21, 2.5, []]]);
    // 3 below is too far for the continue bonus.
    assert.deepEqual(bonuses(bias, { 5: 10, 21: 7 }, [20]), []);
    // After "Pi Pocket", nothing continues; a start still can.
    assert.deepEqual(bonuses(bias, { 5: 10, 20: 9 }, [20, 21, 22]), [[20, 1.5, [21]]]);
    // After "Neon"'s first token, its second is only lifted within the narrow window of an everyday word.
    assert.deepEqual(bonuses(bias, { 5: 10, 31: 9 }, [30]), [[31, 2.5, []]]);
    assert.deepEqual(bonuses(bias, { 5: 10, 31: 8 }, [30]), []);
});

test("a beam step without the bias gives the best tokens with their log-probabilities", () => {
    const values = { 5: 10, 6: 9, 7: 3 };
    const expected = logSoftmax(values);
    const candidates = expand(undefined, start(), logits(values), 2);

    assert.deepEqual(
        candidates.map((candidate) => candidate.id),
        [5, 6],
    );
    close(candidates[0]!.score, expected[5]!, "best");
    close(candidates[1]!.score, expected[6]!, "second");
    assert.ok(candidates.every((candidate) => candidate.bonus === 0 && candidate.ahead.size === 0));
});

test("with the bias, a lifted start passes the best, its score stays at most 0, and the rest keep their own", () => {
    const values = { 5: 10, 20: 9, 7: 3 };
    const raw = logSoftmax(values);
    const candidates = expand(bias, start(), logits(values), 2).sort((a, b) => b.score - a.score);
    const [first, second] = candidates;

    assert.equal(first!.id, 20);
    assert.equal(second!.id, 5);
    close(first!.score, Math.min(0, raw[20]! + 1.5), "start");
    close(first!.bonus, first!.score - raw[20]!, "the start's part");
    assert.ok(first!.bonus > 0 && first!.score <= 0);
    assert.deepEqual([...first!.ahead.keys()], [21]);
    close(second!.score, raw[5]!, "best");
});

/** The scores of the candidates of `hypothesis` for `values`, by token. */
const scores = (hypothesis: Hypothesis, values: Record<number, number>) =>
    Object.fromEntries(
        expand(bias, hypothesis, logits(values), 3).map((candidate) => [candidate.id, candidate]),
    );

test("a child that does not continue a start gives its bonus back, and one that does keeps it", () => {
    const pending: Hypothesis = {
        tokens: [20],
        score: -1,
        ahead: bias.root.get(20)!.next,
        bonus: 0.75,
    };

    // "Pocket" 0.5 below the best continues "Pi Pocket": it keeps the bonus, with the continue bonus too; the best
    // token and the end do not continue it, and give the bonus back.
    let values: Record<number, number> = { 5: 10, 21: 9.5, 2: 9 };
    let raw = logSoftmax(values);
    let got = scores(pending, values);

    close(got[21]!.score, -1 + Math.min(0, raw[21]! + 2.5), "continued");
    close(got[5]!.score, -1 - 0.75 + raw[5]!, "not continued");
    close(got[2]!.score, -1 - 0.75 + raw[2]!, "the end");

    // "Pocket" 2.5 below is past the lookahead (and gets no continue bonus): it gives the bonus back too.
    values = { 5: 10, 21: 7.5, 2: 9 };
    raw = logSoftmax(values);
    got = scores(pending, values);
    close(got[21]!.score, -1 - 0.75 + raw[21]!, "too far");
});

test("a start that fails its lookahead loses to the best token it passed, over two steps", () => {
    // Step 1: "Pi" 0.6 below the best passes it with the start bonus.
    const first = scores(start(), { 5: 10, 20: 9.4 });

    assert.ok(first[20]!.score > first[5]!.score);

    // Step 2, the same logits after each: nothing continues "Pi", so it gives the bonus back and is behind again.
    const next = { 6: 10, 7: 9 };
    const afterStart = scores({ tokens: [20], ...first[20]! }, next);
    const afterBest = scores({ tokens: [5], ...first[5]! }, next);

    assert.ok(afterBest[6]!.score > afterStart[6]!.score);
    close(
        afterStart[6]!.score - afterBest[6]!.score,
        first[20]!.score - first[20]!.bonus - first[5]!.score,
        "raw",
    );
});

test("a step that lifts a continuation and a start keeps both bonuses at least 0", () => {
    // After "Pi": "Pocket" continues it, and "Neon" starts a term, both close to the best.
    const got = scores(
        { tokens: [20], score: 0, ahead: new Map(), bonus: 0 },
        { 21: 10, 30: 9, 5: 9 },
    );

    assert.equal(got[21]!.bonus, 0);
    assert.ok(got[30]!.bonus > 0);
    assert.ok(got[30]!.score <= 0);
    close(got[5]!.score, logSoftmax({ 21: 10, 30: 9, 5: 9 })[5]!, "unlifted");
});

test("a continuation of an everyday-word term only counts within its narrow window", () => {
    // After "Neon"'s first token, its second 1.8 below the best is within the lookahead but not the narrower window
    // of an everyday word: the start's bonus goes back.
    const pending: Hypothesis = {
        tokens: [30],
        score: -1,
        ahead: bias.root.get(30)!.next,
        bonus: 0.5,
    };
    const values = { 5: 10, 31: 8.2 };
    const got = scores(pending, values);

    close(got[31]!.score, -1 - 0.5 + logSoftmax(values)[31]!, "everyday word");
});

/** Run the engine process on the stand-in in `hush`, dictate 2 seconds of loud audio, and give the answers. */
async function dictate(hush: string, open: Record<string, unknown>, env: Record<string, string>) {
    const child = spawn(
        process.execPath,
        [engine, join(hush, "runtime"), join(hush, "moonshine-base-int8"), join(hush, "cache")],
        { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } },
    );
    const lines = createInterface({ input: child.stdout });
    const next = () =>
        new Promise<Record<string, unknown>>((resolve) => {
            lines.once("line", (line) => resolve(JSON.parse(line) as Record<string, unknown>));
        });
    const samples = new Int16Array(16_000 * 2).map((_, index) =>
        index % 40 < 20 ? 16_000 : -16_000,
    );
    const answers: Record<string, unknown>[] = [];

    assert.deepEqual(await next(), { ready: true });

    for (const request of [
        { id: 1, op: "open", stream: "s", ...open },
        { id: 2, op: "audio", stream: "s", pcm: Buffer.from(samples.buffer).toString("base64") },
        { id: 3, op: "close", stream: "s" },
    ]) {
        child.stdin.write(`${JSON.stringify(request)}\n`);
        answers.push(await next());
    }

    child.stdin.end();
    await once(child, "exit");

    return {
        partial: answers[1]?.partial,
        final: (answers[2]?.final as string[]).join(" "),
    };
}

for (const legacy of [false, true]) {
    const path = legacy ? "legacy merged decoder (v0.3.0)" : "slim decoder (v0.3.1)";

    test(`the ${path}: a settled phrase is searched with the beam, and partials stay greedy`, async () => {
        const hush = mkdtempSync(join(root, "hush-beam-"));
        const env = { HUSH_FAKE_BEAM: "1", HUSH_FAKE_TERM: "" };

        fakeEngine(hush, { legacy });

        // On (the default): greedy decoding says "zyzzyva" while the phrase is still coming, and the beam "b" once
        // it settles; with the term bias off too.
        assert.deepEqual(await dictate(hush, {}, env), { partial: "zyzzyva", final: "b" });
        assert.deepEqual(await dictate(hush, { beam: true }, env), {
            partial: "zyzzyva",
            final: "b",
        });
        assert.deepEqual(await dictate(hush, { bias: false }, env), {
            partial: "zyzzyva",
            final: "b",
        });
        // The end as the best first token is no words, with the beam too, even when a short phrase ends surely.
        assert.deepEqual(await dictate(hush, {}, { ...env, HUSH_FAKE_BEAM: "empty" }), {
            partial: "",
            final: "",
        });
        // Off: the settled phrase is greedy too.
        assert.deepEqual(await dictate(hush, { beam: false }, env), {
            partial: "zyzzyva",
            final: "zyzzyva",
        });
    });

    test(`the ${path}: the term bias works inside the beam as in greedy decoding`, async () => {
        const hush = mkdtempSync(join(root, "hush-beam-"));

        fakeEngine(hush, { legacy, terms: true });

        for (const beam of [true, false]) {
            const said = async (mode: string, bias = true) =>
                (await dictate(hush, { beam, bias }, { HUSH_FAKE_TERM: mode, HUSH_FAKE_BEAM: "" }))
                    .final;

            // "Neon" 1 below, and its "on" close after it.
            assert.equal(await said("near"), "Neon Neon", `beam ${beam}`);
            // An "on" 2 below is too far for an everyday word, and none at all drops the start.
            assert.equal(await said("far"), "zyzzyva zyzzyva", `beam ${beam}`);
            assert.equal(await said("stops"), "zyzzyva zyzzyva", `beam ${beam}`);
            // Biasing off: the words of the model alone.
            assert.equal(await said("near", false), "zyzzyva zyzzyva", `beam ${beam}`);
        }
    });
}
