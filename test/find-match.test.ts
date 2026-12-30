/** The rules for what Find matches: the app's own, those of the examples, and what a module cannot give. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

type Spans = [number, number][] | null;
type Entry = { text: string; speaker?: string; role?: string };

const load = (path: string) => import(new URL(`../${path}`, import.meta.url).href);
const { matcher, readMatch, STOCK_MATCH } = await load("web/find-match.js");
const { acceptedData, createPoints } = await load("web/points.js");
const TARGET = "screen:core:sheet:find";

const find = (match: unknown, query: string, { text, speaker = "", role = "user" }: Entry): Spans =>
    matcher(match, query)({ text, speaker, role });
const holds = (match: unknown, query: string, entry: Entry) => find(match, query, entry) !== null;
/** What is marked in a text, with these switches on. */
const marked = (match: unknown, query: string, text: string, on: string[] = [], role = "user") =>
    (matcher(match, query, new Set(on))({ text, speaker: "Ada", role }) as Spans)?.map(
        ([at, length]) => text.slice(at, at + length),
    ) ?? null;

/** What an example gives Find, as its module says it. */
async function example(name: string) {
    let given: { data: { match: unknown }; component?: unknown } | undefined;

    (await load(`docs/examples/${name}.js`)).default({
        contribute: (point: string, spec: typeof given) => {
            assert.equal(point, TARGET);
            given = spec;
        },
    });

    return readMatch(given!.data.match);
}

test("the app's own rule finds what was typed as it is, and nothing else", () => {
    const parts = ["port", "Import ", "a  b", '"x y"', "from:pi", "-", "é", "."];

    for (let seed = 0; seed < 400; seed++) {
        const text = Array.from({ length: 5 }, (_, i) => parts[(seed * (i + 3) + i * i) % 8]).join(
            "",
        );
        const query = parts[seed % 8]! + (seed % 3 ? "" : parts[(seed >> 3) % 8]!);
        const needle = query.trim().toLowerCase();
        const at = text.toLowerCase().indexOf(needle);

        assert.deepEqual(
            find(STOCK_MATCH, query, { text }),
            at === -1 ? null : [[at, needle.length]],
        );
    }

    assert.equal(find(STOCK_MATCH, "  ", { text: "a" }), null);
});

test("the examples find what the app's own rule does not, and leave out what it finds", async () => {
    const from = await example("find-from");
    const exact = await example("find-exact");
    const reply = {
        text: "Finished on staging, so the deploy is out",
        speaker: "Pi",
        role: "assistant",
    };

    assert.equal(holds(STOCK_MATCH, "deploy finished", reply), false);
    assert.deepEqual(find(from, "deploy finished", reply), [
        [0, 8],
        [28, 6],
    ]);
    assert.deepEqual(find(from, "from:pi", reply), []);
    assert.equal(holds(from, "deploy FROM:Pi", reply), true);
    assert.equal(holds(from, "deploy from:neon", reply), false);
    assert.equal(holds(from, "deploy -staging", reply), false);
    assert.equal(holds(from, "deploy -parser", reply), true);
    assert.equal(holds(from, '"deploy is" from:pi', reply), true);
    assert.equal(holds(from, '"is deploy" from:pi', reply), false);
    assert.equal(holds(from, 'from:"ada lo" out', { ...reply, speaker: "Ada Lovelace" }), true);
    // While a person still types the name, the other words decide. Alone, it finds nothing yet.
    assert.equal(holds(from, "deploy from:", reply), true);
    assert.equal(holds(from, "parser -", reply), false);
    assert.equal(holds(from, "from:", reply), false);

    assert.equal(holds(STOCK_MATCH, "port", { text: "Import it" }), true);
    assert.equal(holds(exact, "port", { text: "Import it, ports" }), false);
    assert.deepEqual(find(exact, "port", { text: "Import on port 80" }), [[10, 4]]);
    assert.equal(holds(exact, ".ts", { text: "see app.ts" }), true);
    assert.equal(holds(exact, "caf", { text: "café" }), false);
    assert.equal(holds(exact, "𝒶", { text: "𝒶𝒷" }), false);
});

test("capitals count only where a rule asks, and what is marked is what the text has there", async () => {
    const exact = readMatch({ text: "part", case: "exact" });
    const both = await example("find-case");
    const people = await example("find-people");

    assert.deepEqual(marked(STOCK_MATCH, "PORT", "Port port"), ["Port"]);
    assert.deepEqual(marked(exact, "port", "Port port"), ["port"]);
    assert.equal(marked(exact, "PORT", "Port port"), null);
    assert.deepEqual(marked(readMatch({ text: "part", case: "ignore" }), "PORT", "a port"), [
        "port",
    ]);

    // A small letter that is longer than its capital moves nothing, before the match or in it.
    for (const text of ["İİİ Straße Ölçü end", "𝒶 İ ÖLÇÜ end"]) {
        assert.deepEqual(marked(STOCK_MATCH, "end", text), ["end"]);
        assert.deepEqual(marked(STOCK_MATCH, "ölçü E", text)?.[0]?.toLowerCase(), "ölçü e");
    }

    assert.deepEqual(marked(STOCK_MATCH, "istanbul", "İstanbul"), null);
    assert.deepEqual(marked(STOCK_MATCH, "İSTANBUL", "in İstanbul now"), ["İstanbul"]);
    assert.deepEqual(marked(STOCK_MATCH, "x i", "x İ y"), ["x İ"]);
    assert.equal(marked(exact, "ÖLÇÜ", "ölçü"), null);
    assert.deepEqual(marked(exact, "Öl", "ölçü Ölçü"), ["Öl"]);

    // The 2 switches of an example, alone and together.
    const text = "Import the port. Port 80";

    assert.deepEqual(marked(both, "port", text), ["port"]);
    assert.deepEqual(find(both, "port", { text }), [[2, 4]]);
    assert.deepEqual(marked(both, "Port", text, ["case"]), ["Port"]);
    assert.equal(marked(both, "Por", text, ["words"]), null);
    assert.deepEqual(marked(both, "Port", text, ["case", "words"]), ["Port"]);
    assert.equal(marked(both, "PORT", text, ["case", "words"]), null);

    // Another module's, which have nothing to do with capitals.
    assert.equal(marked(people, "80 import", text), null);
    assert.deepEqual(marked(people, "80 import", text, ["any-order"]), ["Import", "80"]);
    assert.equal(marked(people, "port", text, ["people"], "assistant"), null);
    assert.deepEqual(marked(people, "port", text, ["people"]), ["port"]);

    // A prefix takes no capitals, and leaves those after it. A speaker can.
    const from = readMatch({
        prefix: "İn:",
        then: { speaker: "word", case: "exact" },
        else: { text: "part", case: "exact" },
    });

    assert.deepEqual(marked(from, "İN:Ada", "x"), []);
    assert.equal(marked(from, "İN:ada", "x"), null);
});

test("a rule puts the others together, and marks only what counted", () => {
    const text = "alpha beta";
    const any = readMatch({
        any: [
            { all: [{ every: { text: "part" } }, { role: "assistant" }] },
            { some: { text: "start" } },
        ],
    });

    assert.deepEqual(find(any, "eta alpha", { text }), [[0, 5]]);
    assert.equal(holds(any, "eta lpha", { text }), false);
    assert.equal(holds(any, "eta lpha", { text, role: "assistant" }), true);
    // Nothing to show for an entry with no words.
    assert.equal(holds(readMatch({ role: "user" }), "x", { text: " " }), false);

    // Past the last word that counts, the rest is one phrase: a long paste stays cheap and still has to match.
    const pasted = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
    const every = readMatch({ every: { text: "part" } });

    assert.equal(holds(every, pasted, { text: pasted }), true);
    assert.equal(holds(every, `${pasted} x`, { text: pasted }), false);
});

test("a rule that does not fit is refused, and one that does is a copy", () => {
    const loop: Record<string, unknown> = {};

    loop.not = loop;

    const switched = (toggles: unknown, when?: string) => ({
        toggles,
        rule: when
            ? { when, then: { text: "word" }, else: { text: "part" } }
            : { text: "part" as unknown },
    });

    for (const [bad, why] of [
        [null, /give a rule/],
        ["part", /give a rule/],
        [/x/, /give 1 of/],
        [{}, /give 1 of/],
        [{ text: "regex" }, /match: text is one of/],
        [{ text: "part", role: "user" }, /give 1 of/],
        [{ role: "system" }, /role is one of/],
        [{ any: [] }, /list of rules/],
        [{ all: [{ text: "part" }, { word: 1 }] }, /match\.all\[1\]: give 1 of/],
        [{ prefix: "", then: { text: "part" }, else: { text: "part" } }, /prefix is 1 to 24/],
        [{ prefix: "a b", then: { text: "part" }, else: { text: "part" } }, /prefix is 1 to 24/],
        [{ prefix: "a", then: { text: "part" } }, /give 1 of/],
        [{ any: Array.from({ length: 17 }, () => ({ text: "part" })) }, /up to 16/],
        [loop, /up to 16/],
        [{ text: "part", case: "upper" }, /match: case is one of/],
        [{ role: "user", case: "exact" }, /give 1 of/],
        [{ case: "exact" }, /give 1 of/],
        [{ when: "case", then: { text: "part" }, else: { text: "part" } }, /has no switch/],
        [{ when: "Case", then: { text: "part" }, else: { text: "part" } }, /when is the id/],
        [{ toggles: [{ id: "a", label: "A" }], text: "part" }, /give 1 of/],
        [{ not: { toggles: [{ id: "a", label: "A" }], rule: { text: "part" } } }, /match\.not/],
        [switched([]), /1 to 3 switches/],
        [switched("case"), /1 to 3 switches/],
        [switched(["a", "b", "c", "d"].map((id) => ({ id, label: id }))), /1 to 3 switches/],
        [switched([null]), /toggles\[0\]: give a switch/],
        [switched([{ id: "a", label: "A", run: 1 }]), /only an id/],
        [switched([{ id: "a b", label: "A" }]), /id is 1 to 24/],
        [switched([{ id: 1, label: "A" }]), /id is 1 to 24/],
        [switched([{ id: "a", label: 1 }]), /label is 1 to 24/],
        [switched([{ id: "a", label: "A".repeat(25) }]), /label is 1 to 24/],
        [switched([{ id: "a", label: "A\nB" }]), /label is 1 to 24/],
        [switched([{ id: "a", label: "A\u202eB" }]), /label is 1 to 24/],
        [switched([{ id: "a", label: "\u200b" }]), /label is 1 to 24/],
        [switched([{ id: "a", label: "A", default: "yes" }]), /default is true or false/],
        [switched([{ id: "a", label: "A" }]), /match.toggles: no when asks for "a"/],
        [switched([{ id: "b", label: "B" }], "a"), /when "a" has no switch/],
        [
            switched(
                [
                    { id: "a", label: "A" },
                    { id: "a", label: "B" },
                ],
                "a",
            ),
            /its own id/,
        ],
        [
            switched(
                [
                    { id: "a", label: "A" },
                    { id: "b", label: "A" },
                ],
                "a",
            ),
            /its own label/,
        ],
    ] as const) {
        assert.throws(() => readMatch(bad), why);
    }

    const given = { every: { text: "part" } };
    const read = readMatch(given);

    given.every.text = "word";
    assert.equal(JSON.stringify(read), '{"every":{"text":"part"}}');

    const options = switched([{ id: "a", label: "Écrit à la main" }], "a");
    const shown = readMatch(options);

    (options.toggles as { label: string }[])[0]!.label = "Changed";
    assert.deepEqual(
        { ...shown.toggles[0] },
        { id: "a", label: "Écrit à la main", default: false },
    );

    for (const each of [read, read.every, STOCK_MATCH, shown, shown.toggles[0], shown.rule.then]) {
        assert.ok(Object.isFrozen(each) && Object.getPrototypeOf(each) === null);
    }
});

test("Find takes a rule or a component, never both, and other screens take no rule", () => {
    const refused: string[] = [];
    const from = { module: "mine", adds: {} };
    const points = createPoints({
        record: () => undefined,
        rejected: (_: unknown, __: unknown, error: Error) => refused.push(error.message),
    });
    const takes = (spec: object, point = TARGET) =>
        points.takes(point, from, { id: "a", title: "A", point, ...spec });
    const component = () => null;
    const match = { text: "word" };
    const mine = { id: "b", title: "B", point: TARGET, data: { match: { text: "word" } } };

    assert.equal(takes({ data: { match } }), true);
    assert.equal(takes({ component }), true);
    assert.equal(takes({ component, data: { mine: 1 } }), true);
    assert.equal(takes({ component, data: "mine" }), true);
    assert.deepEqual(refused, []);

    // What Find reads is what was checked. The author's own object is not asked again.
    assert.equal(points.takes(TARGET, from, mine), true);
    mine.data.match.text = "part";
    Object.defineProperty(mine, "data", { get: () => assert.fail("read again") });
    assert.equal(points.takes(TARGET, from, mine), true);
    assert.equal(JSON.stringify(acceptedData(mine)), '{"match":{"text":"word"}}');
    assert.ok(Object.isFrozen(acceptedData(mine)));

    // With both, the results that a view gets would tell its module about the words it looked for.
    assert.equal(takes({ component, data: { match } }), false);
    assert.equal(takes({ run: component, data: { match } }), false);
    assert.equal(takes({ data: { mine: 1 } }), false);
    assert.equal(takes({ data: { match: { text: "regex" } } }), false);
    assert.equal(takes({ data: { match } }, "screen:core:sheet:branch"), false);
    assert.match(
        refused.join("\n"),
        /without a component.*\n.*without a component.*\n.*data\.match\n.*one of part.*\n.*needs a component/,
    );
});

test("the guide's rule is one that Find takes", () => {
    const guide = readFileSync(new URL("../docs/extensions/points.md", import.meta.url), "utf8");
    const [, code] = /### Change how Find matches[\s\S]*?```js\n([\s\S]*?)```/.exec(guide)!;
    const setup = new Function(`${code!.replace("export default", "return")}`)();

    setup({
        contribute: (_: string, spec: { data: { match: unknown } }) => {
            assert.equal(holds(readMatch(spec.data.match), "b a", { text: "a b" }), true);
        },
    });
});
