import assert from "node:assert/strict";
import { test } from "node:test";
import { sections } from "../contrib/app-parts/app-parts.js";

const { reader, detail } = await import(
    new URL("../contrib/app-parts/examples/folio/folio/address.js", import.meta.url).href
);

test("omitting the first tab in a compact sections recipe loses the bookmark's meaning", () => {
    // A tempting composition, not a bug in sections or a link made by a shipped page.
    const before = sections("preview", "facts");
    const after = sections("facts", "preview");
    const saved = ["7", "2", before.format("preview")].filter(Boolean).join(".");
    const suffix = saved.split(".")[2] ?? "";

    assert.equal(saved, "7.2"); // indistinguishable from the version itself
    assert.equal(before.parse(suffix), "preview");
    assert.equal(after.parse(suffix), "facts");
});

test("each parent stands alone, and a child keeps the same meaning under another document", () => {
    for (const [suffix, child] of [
        ["", null],
        ["v=2", { version: 2, tab: null }],
        ["v=2&t=preview", { version: 2, tab: "preview" }],
        ["v=2&t=facts", { version: 2, tab: "facts" }],
    ]) {
        assert.deepEqual(detail.parse(suffix), child);
        assert.equal(detail.format(child), suffix);

        for (const doc of [7, 8, Number.MAX_SAFE_INTEGER]) {
            const piece = `d=${doc}` + (suffix ? `&${suffix}` : "");
            const state = { doc, detail: child };

            assert.deepEqual(reader.parse(piece), state);
            assert.equal(reader.format(state), piece);
        }
    }

    assert.equal(reader.parse(""), null);
    assert.equal(reader.format(null), "");
});

test("a bad child invalidates the whole address, including aliases and untrusted paths", () => {
    for (const bad of [
        undefined,
        null,
        7,
        [7],
        "7.2",
        "d=0",
        "d=07",
        "d=-7",
        "d=7&",
        "d=7&&v=2",
        "d=7&t=facts",
        "v=2&d=7",
        "d=7&v=2&",
        "d=7&v=02",
        "d=7&v=2&t=",
        "d=7&v=2&t=Facts",
        "d=7&v=2&t=0",
        "d=7&d=8",
        "d=7&v=1&v=2",
        "d=7&v=2&t=preview&t=facts",
        "d=7&v=2&t=facts\n",
        "d=7&v=2\0",
        "d=７",
        "d=7/path",
        "d=../7",
        "d=7&v=2&t=%66acts",
        "#x/other/read/7",
        "d=7&session=12",
        "d=7&__proto__=x",
        "d=7&v=2&t=constructor",
        "d=7&v=2&t=prototype",
        "d=9007199254740992",
        "d=7&v=9007199254740992",
        "d=7&v=2e2",
        "d=" + "1".repeat(254),
        "d=" + "1".repeat(255),
    ]) {
        assert.equal(reader.parse(bad), undefined, String(bad));
    }
});

test("format refuses malformed peer targets without coercion or getter calls", () => {
    let reads = 0;
    const badGetter = {
        get doc() {
            reads++;

            return 7;
        },
        detail: null,
    };
    const valid = { doc: 7, detail: { version: 2, tab: "facts" } };

    for (const bad of [
        undefined,
        "7.2",
        [],
        [7, 2],
        {},
        { doc: 7 },
        { ...valid, path: "note" },
        { ...valid, [Symbol()]: 1 },
        Object.create(valid),
        badGetter,
        { doc: 7, detail: { version: 1 } },
        { doc: 7, detail: { ...valid.detail, tab: "unknown" } },
        { doc: 7, detail: { ...valid.detail, other: 1 } },
        { doc: 7, detail: "2.preview" },
        ...[null, false, "2", 0, 0.1, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].flatMap(
            (n) => [
                { ...valid, doc: n },
                { ...valid, detail: { ...valid.detail, version: n } },
            ],
        ),
    ]) {
        assert.throws(() => reader.format(bad), TypeError);
    }

    assert.equal(reads, 0);
});
