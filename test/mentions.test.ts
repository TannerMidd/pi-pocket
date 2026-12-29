// What @ in the message box asks (web/mention-search.js): the module that suggests rows, and extensions' sources: when
// they are asked, what they get, the order of their rows, and which row stays chosen.
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import { APP_ROOT } from "../src/server/config.ts";

type Item = { label: string; hint: string; text: string };
type Row = { source: string; path: string; name: string; parent: string; text: string };
type Source = {
    id: string;
    title: string;
    search(query: string, signal: AbortSignal): Promise<Item[]>;
};

type Asked = {
    query: string | null;
    fresh: boolean;
    signal: AbortSignal;
    show(answer: unknown): void;
};
type Found = { rows: Record<string, unknown>[]; loading: unknown; note: unknown; empty: unknown };

const { mentionAt, searchMentions, suggestMentions, chosenIndex } = (await import(
    join(APP_ROOT, "web", "mention-search.js")
)) as {
    mentionAt(text: string, caret: number): { start: number; end: number; query: string } | null;
    suggestMentions(
        run: (input: Asked) => unknown,
        ask: { query: string | null; fresh: boolean },
        changed: () => void,
    ): { found: Found | null; stop(): void };
    searchMentions(sources: Source[], query: string, show: (rows: Row[]) => void): () => void;
    chosenIndex(rows: unknown[], held: unknown, pick: number): number;
};

const item = (label: string): Item => ({ label, hint: "", text: `[${label}](x)` });
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A source that answers when the test says, and what it was asked. */
function source(id: string) {
    const asked: unknown[][] = [];
    let answer!: (items: Item[]) => void;
    let fail!: (error: Error) => void;

    return {
        id,
        title: id,
        asked,
        answer: (...labels: string[]) => answer(labels.map(item)),
        fail: () => fail(new Error("down")),
        search(...args: [string, AbortSignal]) {
            asked.push(args);

            return new Promise<Item[]>((resolve, reject) => {
                answer = resolve;
                fail = reject;
            });
        },
    };
}

/** Starts a search with fake timers, and records each list shown. */
function search(sources: Source[], query = "iss") {
    mock.timers.reset();
    mock.timers.enable({ apis: ["setTimeout"] });
    const shown: string[][] = [];
    const stop = searchMentions(sources, query, (rows) => shown.push(rows.map((row) => row.name)));

    return { shown, stop };
}

test("an @ starts a word, and its query ends at the caret", () => {
    assert.deepEqual(mentionAt("see @src/a.ts now", 8), { start: 4, end: 13, query: "src" });
    assert.deepEqual(mentionAt('see (@"a b" now', 9), { start: 5, end: 11, query: "a " });
    assert.equal(mentionAt("me@example.com", 10), null);
    assert.equal(mentionAt("@a b", 4), null);
});

test("the module that suggests gets the words after @ alone, and shows its rows until the stop", () => {
    let asked!: Asked;
    let changes = 0;
    const suggested = suggestMentions(
        (input) => {
            asked = input;
            input.show({ loading: "Finding…", items: "none yet" });
        },
        { query: "ma", fresh: true },
        () => changes++,
    );

    assert.deepEqual(Object.keys(asked), ["query", "fresh", "signal", "show"]);
    assert.ok(Object.isFrozen(asked));
    assert.equal(asked.query, "ma");
    // What it shows at once is there with the words typed: nothing draws twice.
    assert.deepEqual(suggested.found, { rows: [], loading: "Finding…", note: null, empty: null });
    assert.equal(changes, 0);

    asked.show({
        items: [
            { label: "main.ts", labelHits: [0, 1, "x"], text: "@main.ts", typed: "main.ts" },
            { label: "maps/", hint: "src/", text: "@src/maps/", icon: "folder", more: true },
            { label: "no text" },
            null,
        ],
        empty: "None",
    });
    assert.equal(changes, 1);
    assert.deepEqual(
        suggested.found!.rows.map(({ name, nameHits, parent, text, icon, typed, more }) => [
            name,
            nameHits,
            parent,
            text,
            icon,
            typed,
            more,
        ]),
        [
            ["main.ts", [0, 1], "", "@main.ts", "file", "main.ts", false],
            ["maps/", [], "src/", "@src/maps/", "folder", null, true],
        ],
    );
    suggested.stop();
    assert.ok(asked.signal.aborted);
    asked.show({ items: [] });
    assert.equal(changes, 1);
    assert.equal(suggested.found!.rows.length, 2);

    // With no such module there is nothing to show, not even that nothing matches.
    assert.equal(
        suggestMentions(
            () => false,
            { query: "ma", fresh: true },
            () => {},
        ).found,
        null,
    );
});

test("a source is asked after a pause, with the words after @ and a signal alone", () => {
    const one = source("one");
    const { stop } = search([one]);

    mock.timers.tick(149);
    assert.equal(one.asked.length, 0);
    mock.timers.tick(1);
    assert.equal(one.asked.length, 1);
    assert.equal(one.asked[0]!.length, 2);
    assert.equal(one.asked[0]![0], "iss");
    assert.ok(one.asked[0]![1] instanceof AbortSignal);
    stop();

    // Words that change before the pause ends are never sent.
    const two = source("two");

    search([two]).stop();
    mock.timers.tick(1000);
    assert.equal(two.asked.length, 0);
});

test("a later answer goes below, and a slow or failed source holds nothing up", async () => {
    const slow = source("slow");
    const broken = source("broken");
    const fast = source("fast");
    const { shown, stop } = search([slow, broken, fast]);

    mock.timers.tick(150);
    fast.answer("B1", "B2");
    broken.fail();
    await settle();
    assert.deepEqual(shown, [["B1", "B2"]]);
    slow.answer("A1");
    await settle();
    assert.deepEqual(shown.at(-1), ["B1", "B2", "A1"]);
    stop();
});

test("an answer after the stop, or after 5 seconds, is not shown", async () => {
    const one = source("one");
    const first = search([one]);

    mock.timers.tick(150);
    first.stop();
    assert.equal((one.asked[0]![1] as AbortSignal).aborted, true);
    one.answer("old");
    await settle();
    assert.deepEqual(first.shown, []);

    const two = source("two");
    const second = search([two]);

    mock.timers.tick(150);
    mock.timers.tick(5000);
    assert.equal((two.asked[0]![1] as AbortSignal).aborted, true);
    two.answer("late");
    await settle();
    assert.deepEqual(second.shown, []);
    second.stop();
});

test("an empty answer shows nothing", async () => {
    const one = source("one");
    const { shown, stop } = search([one]);

    mock.timers.tick(150);
    one.answer();
    await settle();
    assert.deepEqual(shown, []);
    stop();
});

test("a source's chosen row stays chosen when files or widgets arrive above it", () => {
    const row = {};

    assert.equal(chosenIndex([row], row, 0), 0);
    assert.equal(chosenIndex(["file", "file", row], row, 0), 2);
    // Gone, or none held: the row at `pick`, within the list.
    assert.equal(chosenIndex(["a", "b"], row, 5), 1);
    assert.equal(chosenIndex(["a", "b"], null, 1), 1);
});
