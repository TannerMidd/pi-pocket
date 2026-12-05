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

const engine = join("src", "server", "extensions", "hush", "engine.cjs");
const { biasBonuses, createBias } = createRequire(import.meta.url)(`../${engine}`) as {
    biasBonuses: (
        bias: Bias,
        logits: Float32Array,
        bestVal: number,
        tokens: number[],
    ) => Map<number, { bonus: number; ahead: Map<number, Node> }>;
    createBias: (terms: Term[], startIds: number[]) => Bias;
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

// Terms: 20 21 22 ("Pi Pocket"), 30 31 ("Neon", an everyday word too), and 21 ("Pocket" alone).
const bias = createBias(
    [{ ids: [20, 21, 22] }, { ids: [30, 31], confusable: true }, { ids: [21] }],
    [20, 21, 30],
);

test("inside the beam, each start within its window gets the start bonus and the tokens that continue it", () => {
    // "Pi" 4 below the best is within the window; "Neon" 1 below is within the narrower one of an everyday word.
    assert.deepEqual(bonuses(bias, { 5: 10, 20: 6, 30: 9 }), [
        [20, 1.5, [21]],
        [30, 1.5, [31]],
    ]);
    // "Pi" 6 below and "Neon" 2 below are too far.
    assert.deepEqual(bonuses(bias, { 5: 10, 20: 4, 30: 8 }), []);
});

test("inside the beam, a continuation gets the continue bonus and no lookahead, and wins over a start", () => {
    // After "Pi", "Pocket" both continues "Pi Pocket" and starts the term "Pocket": the larger bonus stays.
    assert.deepEqual(bonuses(bias, { 5: 10, 21: 7 }, [20]), [[21, 2.5, []]]);
    // After "Pi Pocket", nothing continues; a start still can.
    assert.deepEqual(bonuses(bias, { 5: 10, 20: 9 }, [20, 21, 22]), [[20, 1.5, [21]]]);
    // After "Neon"'s first token, its second is only lifted close to the best.
    assert.deepEqual(bonuses(bias, { 5: 10, 31: 9 }, [30]), [[31, 2.5, []]]);
    assert.deepEqual(bonuses(bias, { 5: 10, 31: 8 }, [30]), []);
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
                (await dictate(hush, { beam, bias }, { HUSH_FAKE_TERM: mode })).final;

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
