// How the transcript reads a conversation (web/turns.js): Pi's answers as runs of words and groups of calls, and which
// calls can still run.
import assert from "node:assert/strict";
import { test } from "node:test";

type Block =
    | { type: "text"; text: string }
    | { type: "thinking"; text: string }
    | { type: "toolCall"; id: string; name: string; args: Record<string, unknown> };
type Entry = { id?: number; kind: string; blocks?: Block[]; stopReason?: string; text?: string };
type Step = { block: Block; entry?: Entry; streaming: boolean; canRun: boolean };
type Item = {
    type: "row" | "activity" | "reply" | "mark" | "inline";
    key: string | number;
    entry?: Entry;
    steps?: Step[];
    before?: Step[];
    anchors?: number[];
    anchor?: boolean;
    end?: boolean;
    step?: Step;
};
type Items = Item[] & { state: unknown };
type Turns = {
    activityStep(
        block: Block,
        key: string,
        state: string,
    ): { label: string; subject: string | null };
    summarize(steps: { block: Block }[], thinking: boolean, safe?: boolean): string;
    setCallSummary(summary: () => { verb: string } | undefined): void;
    itemsOf: (
        rows: Entry[],
        partial: Entry | null,
        options?: { prefix?: string; from?: unknown; talk?: boolean; surfaceCalls?: Set<string> },
    ) => Items;
};

// A plain ES module of the web app's: a path the type checker does not follow, as it has no types of its own.
const turns = (await import(new URL("../web/turns.js", import.meta.url).href)) as Turns;
const { viewRows } = (await import(
    new URL("../web/transcript-views.js", import.meta.url).href
)) as {
    viewRows(
        items: Items,
        authors: Record<number, string>,
        written: (entry: Entry) => string,
    ): readonly { key: string; id: string | null; role: string; text: string; at: number | null }[];
};

const call = (id: string, name = "bash", args: Record<string, unknown> = {}): Block => ({
    type: "toolCall",
    id,
    name,
    args,
});
const said = (text: string): Block => ({ type: "text", text });
const thought: Block = { type: "thinking", text: "hmm" };
const user = (id: number): Entry => ({ id, kind: "user", text: "do it" });
const answer = (id: number, blocks: Block[], stopReason = "toolUse"): Entry => ({
    id,
    kind: "assistant",
    blocks,
    stopReason,
});
const shape = (items: Items) =>
    items.map((item) =>
        item.type === "activity"
            ? `${item.key}[${item.steps!.length}${item.before?.length ? `+${item.before.length}` : ""}]`
            : item.key,
    );
/** The tool of that name before 0.28: its calls are still in old sessions. */
const INLINE = "artifact_inline";

test("Pi's calls across answers fold into one group, and words end it", () => {
    const rows = [
        user(1),
        answer(2, [thought, call("a", "grep")]),
        answer(3, [call("b", "read", { path: "x" })]),
        answer(4, [said("Found it.")], "stop"),
        user(5),
        answer(6, [call("c"), said("  "), call("d")]),
        answer(7, [said("Done.")], "stop"),
    ];

    assert.deepEqual(shape(turns.itemsOf(rows, null)), [
        1,
        "a1:0[3]",
        "r1:0",
        5,
        // A blank text block between calls does not split them.
        "a5:0[2]",
        "r5:0",
    ]);
});

test("only the newest answer that asked for tools has calls that can still run", () => {
    const rows = [user(1), answer(2, [call("a")], "aborted"), user(3), answer(4, [call("b")])];
    const items = turns.itemsOf(rows, null);
    const steps = items.filter((item) => item.type === "activity").flatMap((item) => item.steps!);

    assert.deepEqual(
        steps.map((step) => step.canRun),
        [false, true],
    );
    // Once the next answer is being written, the calls before it are done.
    const writing = turns.itemsOf(rows, { kind: "assistant", blocks: [call("c")] });

    assert.deepEqual(
        writing
            .filter((item) => item.type === "activity")
            .flatMap((item) => item.steps!.map((step) => step.canRun)),
        [false, false, true],
    );
});

test("an artifact_inline call is its own item between the words and the steps around it", () => {
    const rows = [
        user(1),
        answer(2, [call("a", "grep"), said("Here:"), call("page", INLINE), call("b", "read")]),
        answer(3, [said("Try it.")], "stop"),
    ];
    const items = turns.itemsOf(rows, null);

    assert.deepEqual(
        items.map((item) => item.type),
        ["row", "activity", "reply", "inline", "activity", "reply"],
    );
    assert.equal(items[3]!.key, "ipage", "named by its call, as a streamed one is");
    assert.equal(items[3]!.step!.entry, rows[1], "its entry, for a stored call");
    assert.equal(items[3]!.step!.canRun, false);
    // Streaming, the same call keeps its key.
    const writing = turns.itemsOf(rows.slice(0, 1), {
        kind: "assistant",
        blocks: [said("Here:"), call("page", INLINE)],
    });

    assert.equal(writing.at(-1)!.key, "ipage");
    assert.equal(writing.at(-1)!.step!.entry, undefined);
});

test("an artifact call with inline: true is an inline item, as artifact_inline was; without it, a step", () => {
    const page = (id: string, args: Record<string, unknown>) => call(id, "artifact", args);
    const rows = [
        user(1),
        answer(2, [said("Here:"), page("new", { inline: true }), page("plain", { id: "a" })]),
        answer(3, [said("Try it.")], "stop"),
    ];
    const items = turns.itemsOf(rows, null);

    assert.deepEqual(
        items.map((item) => item.type),
        ["row", "reply", "inline", "activity", "reply"],
    );
    assert.equal(items[2]!.key, "inew");
    // Streaming, the same call is a card as soon as its arguments say so.
    const writing = turns.itemsOf(rows.slice(0, 1), {
        kind: "assistant",
        blocks: [said("Here:"), page("new", { inline: true })],
    });

    assert.equal(writing.at(-1)!.type, "inline");
});

test("a jump to an answer lands on its words, or on its card when it has none", () => {
    const talking = turns.itemsOf(
        [user(1), answer(2, [call("p", INLINE), said("Hi")], "stop")],
        null,
    );
    const silent = turns.itemsOf([user(1), answer(2, [call("p", INLINE)])], null);

    assert.deepEqual(talking[1]!.anchors, [], "the words take it");
    assert.equal(talking[2]!.anchor, true);
    assert.deepEqual(silent[1]!.anchors, [2]);
});

test("conversation views get only personal prompts and full prose runs in the visible window", () => {
    const skill = '<skill name="fix" location="/private">\nhidden\n</skill>\n\nThis one';
    const long = "word ".repeat(2_000);
    const rows = [
        { ...user(1), text: skill, at: 10, files: ["/private"] },
        { ...user(2), text: "[via linked session x] hidden" },
        { ...user(3), text: "hidden", presentation: { label: "Folded" } },
        { kind: "turnNote", id: 4, text: "hidden" },
        answer(5, [thought, said("One"), call("tool", "bash", { command: "hidden" }), said(long)]),
        { ...user(6), text: "[scheduled] hidden" },
        answer(7, [call("inline", INLINE, { html: "hidden" })]),
    ];
    const shown = viewRows(turns.itemsOf(rows, null), { 1: "a", 3: "a", 6: "a" }, (e) => e.text!);

    assert.deepEqual(shown, [
        { key: "1", id: "1", role: "user", text: "/skill:fix This one", at: 10 },
        { key: "r4:0", id: "5", role: "assistant", text: "One", at: null },
        { key: "r4:1", id: "5", role: "assistant", text: long, at: null },
    ]);
    assert.ok(Object.isFrozen(shown) && shown.every(Object.isFrozen));
});

test("the conversation reuses committed rows and follows a growing reply through completion", () => {
    const rows = [user(1), answer(2, [said("two"), said("blocks")], "stop")];
    let reads = 0;
    const show = (items: Items) =>
        viewRows(items, { 1: "me" }, (entry) => {
            reads++;

            return entry.text!;
        });
    const live = (text: string) =>
        show(turns.itemsOf(rows, { kind: "assistant", blocks: [thought, said(text)] }));
    const first = live("a");
    const next = live("ab");
    const done = show(turns.itemsOf([...rows, answer(3, [thought, said("abc")], "stop")], null));

    assert.equal(reads, 1);
    assert.equal(first[1]!.text, "two\nblocks");
    assert.equal(first[0], done[0]);
    assert.equal(next[1], done[1]);
    assert.deepEqual(
        [first, next, done].map((each) => each[2]!.text),
        ["a", "ab", "abc"],
    );
    assert.equal(first[2]!.key, done[2]!.key);
    assert.equal(next[2]!.id, null);
    assert.equal(done[2]!.id, "3");
    // A corrected entry can reuse the first block without keeping everything that followed it.
    const corrected = answer(2, [rows[1]!.blocks![0]!, said("words")], "stop");

    assert.equal(show(turns.itemsOf([rows[0]!, corrected], null))[1]!.text, "two\nwords");
    assert.equal(viewRows(turns.itemsOf(rows, null), {}, () => "")[0]!.role, "assistant");
});

test("only the exact public surface call becomes a card, including in earlier history", () => {
    const blocks = [call("shown", "poll"), call("unrelated", "poll", { inline: true })];
    const rows = [{ id: 1, kind: "assistant", blocks }];

    for (const prefix of ["", "h"]) {
        const items = turns.itemsOf(rows, null, { prefix, surfaceCalls: new Set(["shown"]) });

        assert.deepEqual(
            items.map((item) => item.type),
            ["inline", "activity"],
        );
        assert.deepEqual(items[0]!.anchors, [1]);
        assert.equal(items[0]!.step?.block, blocks[0]);
        assert.equal(items[1]!.steps?.[0]?.block, blocks[1]);
        assert.deepEqual(
            turns.itemsOf(rows, null, { prefix }).map((item) => item.type),
            ["activity"],
        );
    }
});

test("activity models count distinct subjects without copying private labels or text", () => {
    const blocks = [
        { type: "thinking", text: "PRIVATE reasoning" } as const,
        call("one", "edit", { path: "PRIVATE-file.txt" }),
        call("two", "edit", { path: "PRIVATE-file.txt" }),
        call("three", "bash", { command: "PRIVATE command" }),
        call("four", "PRIVATE-tool"),
    ];
    const items = blocks.map((block) => ({ block }));
    const steps = blocks.map((block, n) => turns.activityStep(block, String(n), "done"));

    turns.setCallSummary(() => ({ verb: "PRIVATE from extension" }));

    try {
        assert.match(turns.summarize(items, false), /PRIVATE from extension/);
        assert.equal(
            turns.summarize(items, false, true),
            "Thought, edited 1 file, ran 1 command, used 1 tool",
        );
        assert.equal(steps[1]!.subject, "file");
        assert.equal(steps[4]!.label, "Tool");
        assert.ok(steps.every(Object.isFrozen));
        assert.doesNotMatch(JSON.stringify(steps), /PRIVATE/);
    } finally {
        turns.setCallSummary(() => undefined);
    }
});

test("two inline calls with one id get keys of their own", () => {
    const items = turns.itemsOf(
        [user(1), answer(2, [call("same", INLINE), call("same", INLINE)])],
        null,
    );
    const keys = items.filter((item) => item.type === "inline").map((item) => item.key);

    assert.equal(keys.length, 2);
    assert.equal(new Set(keys).size, 2);
});
