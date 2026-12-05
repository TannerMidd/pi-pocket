// Hush's term biasing: the trie and the pick of each decoder step (`createBias`, `biasPick`), the lookahead
// (`continues`), the guard for terms that are also everyday words, the term list `terms.json`, and both decoder paths
// of the real engine process with a stand-in for `onnxruntime-node` (`hush-fake.ts`): without biasing the words are
// those of greedy decoding, and with it the term comes out only where the lookahead and the guard let it.
import { root } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fakeEngine } from "./hush-fake.ts";

type Node = { next: Map<number, Node>; plain: boolean };
type Bias = {
    root: Map<number, Node>;
    start: number;
    continue: number;
    window: number;
    lookahead: number;
    confusableWindow: number;
    depth: number;
    starts: number[];
};
type Term = { text?: string; ids: number[]; confusable?: boolean };

const engine = join("src", "server", "extensions", "hush", "engine.cjs");
const { biasPick, continues, createBias, createTokenizer, everyday, loadTermBias } = createRequire(
    import.meta.url,
)(`../${engine}`) as {
    biasPick: (
        bias: Bias,
        logits: Float32Array,
        bestId: number,
        bestVal: number,
        tokens: number[],
    ) => { id: number; ahead: Map<number, Node> };
    continues: (bias: Bias, logits: Float32Array, ahead: Map<number, Node>) => boolean;
    createBias: (
        terms: Term[],
        startIds: number[],
        options?: Partial<Bias> & { everyday?: unknown },
    ) => Bias;
    everyday: (bias: Bias, text: string) => string;
    createTokenizer: (table: unknown) => { decode: (ids: number[]) => string };
    loadTermBias: (
        path: string,
        decoder: { decode: (ids: number[]) => string },
    ) => Bias | undefined;
};

/** Logits of 40 tokens, 0 but for `values` (id to logit). */
function logits(values: Record<number, number>): Float32Array {
    const out = new Float32Array(40);

    for (const [id, value] of Object.entries(values)) {
        out[Number(id)] = value;
    }

    return out;
}

/** The pick after `tokens` with the best of `values`, and the tokens its lookahead looks for. */
function pick(bias: Bias, values: Record<number, number>, tokens: number[] = []) {
    const out = logits(values);
    let bestId = 0;

    out.forEach((value, id) => {
        if (value > out[bestId]!) {
            bestId = id;
        }
    });

    const { id, ahead } = biasPick(bias, out, bestId, out[bestId]!, tokens);

    return { id, ahead: [...ahead.keys()] };
}

// Terms: 20 21 22 ("Pi Pocket"), 20 23 ("PiP", an everyday word: "pip"), 20 ("Pi"), 30 31 ("Neon", everyday too),
// 25 and 25 26 ("Claude" and "Claude's").
const terms: Term[] = [
    { ids: [20, 21, 22] },
    { ids: [20, 23], confusable: true },
    { ids: [20], confusable: true },
    { ids: [30, 31], confusable: true },
    { ids: [25] },
    { ids: [25, 26] },
];

test("the trie holds each term, and only first tokens in the start list get the start bonus", () => {
    const bias = createBias(terms, [20, 25, 30, 99], { confusableWindow: 1.5 });

    assert.equal(bias.depth, 3);
    assert.deepEqual(bias.starts, [20, 25, 30], "a start that begins no term is left out");
    assert.equal(bias.window, 5);
    assert.equal(bias.confusableWindow, 1.5);
    assert.equal(
        createBias(terms, []).confusableWindow,
        1.5,
        "the engine's guard is on by default",
    );
});

test("a start within the window wins with its bonus, and one further off does not", () => {
    const bias = createBias(terms, [20, 30]);

    // "Pi Pocket" runs through 20, so 20 is not a confusable token: the whole window counts.
    assert.deepEqual(pick(bias, { 5: 10, 20: 9 }), { id: 20, ahead: [21, 23] });
    assert.deepEqual(pick(bias, { 5: 10, 20: 7 }), { id: 5, ahead: [] }, "1.5 does not make up 3");
    assert.deepEqual(pick(bias, { 5: 10, 20: 4.9 }), { id: 5, ahead: [] });
    assert.deepEqual(pick(bias, { 5: 10 }), { id: 5, ahead: [] }, "nothing near: greedy");
    assert.deepEqual(pick(bias, { 20: 10 }), { id: 20, ahead: [] }, "greedy picks it already");
});

test("a start that is a whole term but begins a longer one needs the lookahead too", () => {
    const bias = createBias(terms, [20, 25, 30]);

    // "Claude" beside "Claude's", and "Pi" beside "PiP" and "Pi Pocket".
    assert.deepEqual(pick(bias, { 5: 10, 25: 9 }), { id: 25, ahead: [26] });
    assert.deepEqual(pick(bias, { 5: 10, 20: 9 }), { id: 20, ahead: [21, 23] });
    assert.deepEqual(pick(bias, { 5: 10, 26: 8 }, [25]), { id: 26, ahead: [] }, 'then "\'s"');
});

test("a started term continues with the continue bonus, and a whole term needs no lookahead", () => {
    const bias = createBias(terms, [20, 30]);

    assert.deepEqual(pick(bias, { 5: 10, 21: 8 }, [7, 20]), { id: 21, ahead: [] });
    assert.deepEqual(pick(bias, { 5: 10, 22: 8 }, [20, 21]), { id: 22, ahead: [] });
    assert.deepEqual(pick(bias, { 5: 10, 22: 8 }, [20]), { id: 5, ahead: [] }, "22 follows 21");
    assert.deepEqual(pick(bias, { 5: 10, 21: 7 }, [20]), { id: 5, ahead: [] }, "2.5 is not 3");
});

test("the tokens only everyday-word terms reach get their bonus only close to the best", () => {
    const bias = createBias(terms, [20, 30]);

    // "Neon": a start 1 below the best is taken, 2 below is not (it would be without the guard).
    // "pip install": after 20, the 23 of "PiP" (only "PiP" has it) needs to be within 1.5; the 21 of "Pi Pocket" not.
    assert.deepEqual(pick(bias, { 5: 10, 23: 8.4 }, [20]), { id: 5, ahead: [] });
    assert.deepEqual(pick(bias, { 5: 10, 23: 8.6 }, [20]), { id: 23, ahead: [] });
    assert.deepEqual(pick(bias, { 5: 10, 21: 8.4 }, [20]), { id: 21, ahead: [] });
    assert.deepEqual(
        pick(createBias(terms, [20, 30], { confusableWindow: 5 }), { 5: 10, 23: 8.4 }, [20]),
        { id: 23, ahead: [] },
        "without the guard",
    );

    // "Neon" (30 31): the start bonus is the guard's window, so a start alone wins as before.
    assert.deepEqual(pick(bias, { 5: 10, 30: 9 }), { id: 30, ahead: [31] });
    assert.deepEqual(pick(bias, { 5: 10, 31: 8.4 }, [30]), { id: 5, ahead: [] });
});

test("the lookahead keeps a start only when a token of the term is near the next step's best", () => {
    const bias = createBias(terms, [20, 30]);
    const afterPi = bias.root.get(20)!.next;
    const afterNe = bias.root.get(30)!.next;

    assert.equal(continues(bias, logits({ 5: 10, 21: 8 }), afterPi), true);
    assert.equal(continues(bias, logits({ 5: 10, 21: 7.9 }), afterPi), false);
    assert.equal(continues(bias, logits({ 21: 3 }), afterPi), true, "the best itself");
    // A token that only an everyday-word term reaches must be as close as the guard asks.
    assert.equal(continues(bias, logits({ 5: 10, 23: 8.5 }), afterPi), true);
    assert.equal(continues(bias, logits({ 5: 10, 23: 8 }), afterPi), false);
    assert.equal(continues(bias, logits({ 5: 10, 31: 8 }), afterNe), false);
    assert.equal(
        continues(
            createBias(terms, [30], { confusableWindow: 5 }),
            logits({ 5: 10, 31: 8 }),
            afterNe,
        ),
        true,
        "without the guard, the lookahead's 2",
    );
});

test("a term followed by a word of its everyday use is written as the everyday word", () => {
    const bias = createBias(terms, [], {
        everyday: [
            { text: "PiP", word: "pip", before: ["install", "freeze"] },
            { text: "Neon", word: "neon", before: ["sign", "not a word", 7] },
            { text: "", word: "x", before: ["y"] },
            "junk",
        ],
    });
    const cases: [string, string][] = [
        ["Run PiP install requests.", "Run pip install requests."],
        ["Then PiP freeze, please.", "Then pip freeze, please."],
        ["PiP install numpy.", "Pip install numpy."],
        ["Ask PiP. PiP install it?", "Ask PiP. Pip install it?"],
        ["Turn off the Neon sign.", "Turn off the neon sign."],
        // Another word after it, a longer word, or no space: the term stays.
        ["Ask PiP to install it.", "Ask PiP to install it."],
        ["PiP installs it.", "PiP installs it."],
        ["So PiP, install it.", "So PiP, install it."],
        ["Neon signed off.", "Neon signed off."],
        ["PiPs install", "PiPs install"],
    ];

    for (const [text, expected] of cases) {
        assert.equal(everyday(bias, text), expected, text);
    }

    assert.equal(
        everyday(createBias(terms, []), "Run PiP install."),
        "Run PiP install.",
        "no rules",
    );
});

test("terms.json is a list of token ids, and a model whose tokenizer decodes them otherwise gets no term", () => {
    const file = join("src", "server", "extensions", "hush", "terms.json");
    const list = JSON.parse(readFileSync(file, "utf8")) as {
        version: number;
        startIds: number[];
        terms: Term[];
        everyday: { text: string; word: string; before: string[] }[];
    };

    assert.equal(list.version, 1);
    assert.ok(list.terms.length > 50);

    for (const term of list.terms) {
        assert.equal(typeof term.text, "string");
        assert.ok(term.ids.length > 0 && term.ids.every((id) => Number.isInteger(id) && id > 2));
        assert.ok(term.confusable === undefined || term.confusable === true);
    }

    assert.ok(list.startIds.every((id) => list.terms.some((term) => term.ids[0] === id)));
    assert.ok(list.everyday.length > 0);

    for (const rule of list.everyday) {
        assert.ok(list.terms.some((term) => term.text === rule.text && term.confusable === true));
        assert.equal(rule.word, rule.text.toLowerCase());
        assert.ok(rule.before.every((word) => /^[a-z]+$/.test(word)));
    }

    for (const text of ["Pi Pocket", "PiP", "Pippen", "Neon", "agy", "Greptile"]) {
        assert.ok(
            list.terms.some((term) => term.text === text),
            `${text} is in the list`,
        );
    }

    for (const text of [
        "Tanner",
        "Omarchy",
        "Hyprland",
        "Waybar",
        "Colab",
        "Kokoro",
        "deslop",
        "Deslop",
    ]) {
        assert.equal(
            list.terms.some((term) => term.text === text),
            false,
            `${text} is not in the default list`,
        );
    }

    // A vocabulary of a few pieces decodes none of the ids to its term: no bias, and no error.
    const small = createTokenizer({
        pieces: ["<unk>", "<s>", "</s>", "a"],
        specialIds: [0, 1, 2],
        bytes: [],
    });

    assert.equal(loadTermBias(file, small), undefined);
    assert.equal(loadTermBias(join(root, "no-such-terms.json"), small), undefined);

    // One that decodes some of them keeps those, and only those.
    const pieces = Array.from({ length: 30_000 }, (_, id) => `▁w${id}`);

    pieces[2448] = "▁Ne";
    pieces[265] = "on";

    const bias = loadTermBias(file, createTokenizer({ pieces, specialIds: [0, 1, 2], bytes: [] }));

    assert.ok(bias !== undefined);
    assert.equal(bias.depth, 2);
    assert.deepEqual(bias.starts, [2448]);

    const broken = join(mkdtempSync(join(root, "hush-terms-")), "terms.json");

    writeFileSync(broken, "{");
    assert.equal(loadTermBias(broken, small), undefined);
});

/** Run the engine process on the stand-in in `hush`, and dictate `seconds` of loud audio with or without biasing. */
async function dictate(hush: string, bias: boolean | undefined, mode?: string, seconds = 2) {
    const child = spawn(
        process.execPath,
        [engine, join(hush, "runtime"), join(hush, "moonshine-base-int8"), join(hush, "cache")],
        {
            stdio: ["pipe", "pipe", "pipe"],
            env: { ...process.env, HUSH_FAKE_TERM: mode ?? "" },
        },
    );
    const lines = createInterface({ input: child.stdout });
    const next = () =>
        new Promise<Record<string, unknown>>((resolve) => {
            lines.once("line", (line) => resolve(JSON.parse(line) as Record<string, unknown>));
        });
    const samples = new Int16Array(16_000 * seconds).map((_, index) =>
        index % 40 < 20 ? 16_000 : -16_000,
    );
    const answers: Record<string, unknown>[] = [];

    assert.deepEqual(await next(), { ready: true });

    for (const request of [
        // Settled phrases decode greedily here, as partials do: `hush-beam.test.ts` covers the beam.
        { id: 1, op: "open", stream: "s", beam: false, ...(bias === undefined ? {} : { bias }) },
        { id: 2, op: "audio", stream: "s", pcm: Buffer.from(samples.buffer).toString("base64") },
        { id: 3, op: "close", stream: "s" },
    ]) {
        child.stdin.write(`${JSON.stringify(request)}\n`);
        answers.push(await next());
    }

    child.stdin.end();
    await once(child, "exit");

    return (answers.at(-1)?.final as string[]).join(" ");
}

for (const legacy of [false, true]) {
    const path = legacy ? "legacy merged decoder (v0.3.0)" : "slim decoder (v0.3.1)";

    test(`the ${path}: greedy without biasing, and the term where biasing lets it`, async () => {
        const hush = mkdtempSync(join(root, "hush-bias-"));

        fakeEngine(hush, { legacy, terms: true });

        // Biasing off: the same words as greedy decoding, whatever is close behind.
        for (const mode of [undefined, "near", "far", "stops"]) {
            assert.equal(await dictate(hush, false, mode), "zyzzyva zyzzyva", `${mode}`);
        }

        // On (the default): "Neon" 1 below, and its "on" close after it.
        assert.equal(await dictate(hush, undefined, "near"), "Neon Neon");
        assert.equal(await dictate(hush, true, "near"), "Neon Neon");
        // "Neon" is also an everyday word: an "on" 2 below after "▁Ne" is too far for it, so the start is dropped.
        assert.equal(await dictate(hush, true, "far"), "zyzzyva zyzzyva");
        // The lookahead finds no "on" close after "▁Ne" at all: the start is dropped.
        assert.equal(await dictate(hush, true, "stops"), "zyzzyva zyzzyva");
        // Nothing close behind: the same as greedy.
        assert.equal(await dictate(hush, true), "zyzzyva zyzzyva");
    });
}

test("a model whose vocabulary holds no term decodes greedily with biasing on", async () => {
    const hush = mkdtempSync(join(root, "hush-bias-"));

    fakeEngine(hush);
    assert.equal(await dictate(hush, true, undefined, 1), "zyzzyva");
});
