// What a Find result shows of its message: cut between words, with the match marked in the right place.
import assert from "node:assert/strict";
import { test } from "node:test";
import { snippetAround } from "../web/sheets/find-snippet.js";

const marked = (text: string, needle: string, first = 0) => {
    const at = text.toLowerCase().indexOf(needle);
    const { snippet, from } = snippetAround(text, at, needle.length, first);

    assert.equal(snippet.slice(from, from + needle.length).toLowerCase(), needle);

    return snippet;
};

test("a snippet starts and ends between words, with … where it cuts", () => {
    const words = Array.from({ length: 40 }, (_, index) => `word${index}`).join(" ");
    const snippet = marked(words, "word20");

    assert.match(snippet, /^…word\d+ /);
    assert.match(snippet, / word\d+…$/);
});

test("a short message shows whole, with no …", () => {
    assert.equal(marked("Remember my last map view", "map"), "Remember my last map view");
});

test("a word too long to cut between words is cut inside it, and still marked", () => {
    const path = `/home/demo/${"a".repeat(120)}/map.ts and more`;
    const snippet = marked(path, "map.ts");

    assert.ok(snippet.startsWith("…"));
});

test("a snippet never starts before `first`, the start of a presented input's words", () => {
    const text = "Robin Summary line the words after it mention the map";

    assert.equal(marked(text, "map", text.indexOf("the")), "the words after it mention the map");
});
