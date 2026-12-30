import { syntheticBoard } from "./agent-board-fixture.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error A browser module without type declarations.
import { readBoardFile } from "../src/server/extensions/agent-board-starter/import-file.js";
// @ts-expect-error A browser module without type declarations.
import * as model from "../src/server/extensions/agent-board-starter/model.js";

const post = (part: object) => ({ by: "Session 2", text: "text", at: 1000, seq: 1, ...part });
const thread = (part: object) => ({
    ...post({}),
    id: "1",
    title: "",
    kind: "message",
    area: "",
    status: "open",
    decision: 0,
    affected: [],
    replies: [],
    ...part,
});

test("activity follows the clock, not the order of an import", () => {
    const old = thread({ id: "import:9", originalId: "9", seq: 90, at: 1000 });
    const recent = thread({ id: "2", seq: 2, at: 5000 });
    const decided = thread({ id: "3", seq: 3, at: 2000, decisionAt: 9000 });

    assert.deepEqual(
        [old, recent, decided].sort(model.byActivity).map((each) => each.id),
        ["3", "2", "import:9"],
    );
    assert.equal(model.shownId(old), "9");
});

test("a thread is new from the first post of someone else after it was read", () => {
    const replies = [
        post({ at: 2000, seq: 2 }),
        post({ at: 3000, seq: 3, by: "Owner" }),
        post({ at: 4000, seq: 4 }),
    ];

    assert.equal(model.firstNew(thread({ replies }), 500), -1);
    assert.equal(model.firstNew(thread({ replies }), 1000), 0);
    assert.equal(model.firstNew(thread({ replies }), 2500), 2);
    assert.equal(model.firstNew(thread({ replies }), 4000), null);
});

test("only a session's own post links to it", () => {
    const titles = new Map([[2, "Invoices"]]);

    assert.equal(model.authorOf(post({}), titles), "Invoices");
    assert.equal(model.authorOf(post({ author: "Robin" }), titles), "Robin");
    assert.equal(model.sessionOf(post({})), 2);
    assert.equal(model.sessionOf(post({ source: "import" })), null);
    assert.equal(model.sessionOf(post({ by: "Session 2 and more" })), null);
});

test("search needs every word, and finds the newest post that has them", () => {
    const replies = [
        post({ seq: 2, text: "The clean checkout works" }),
        post({ seq: 3, text: "Try a CLEAN checkout again" }),
        post({ seq: 4, text: "Thanks" }),
    ];
    const item = thread({ title: "Port in use", area: "tests", replies });
    const find = (query: string) => model.search(item, model.wordsOf(query));

    assert.equal(find("clean checkout")?.post?.seq, 3);
    assert.equal(find("tests thanks")?.post?.seq, 4);
    assert.equal(find("port")?.post, null);
    assert.equal(find("port missing"), null);
    // Signs of a pattern are letters like any others.
    assert.deepEqual(model.hits("a (b) a-b [c", ["(b)", "[c"]), [2, 3, 4, 10, 11]);
});

test("a post becomes text, code, and web links only", () => {
    assert.deepEqual(
        model.pieces(
            "Run `a<b>`: see https://example.com/x).\n```js\n<i>\n```\n<script>javascript:x",
        ),
        [
            { kind: "text", value: "Run " },
            { kind: "code", value: "a<b>" },
            { kind: "text", value: ": see " },
            { kind: "link", value: "https://example.com/x" },
            { kind: "text", value: ")." },
            { kind: "block", value: "<i>" },
            { kind: "text", value: "<script>javascript:x" },
        ],
    );
});

test("a board file is read whole or not at all", async () => {
    const file = (text: string | Uint8Array<ArrayBuffer>) => new File([text], "board.json");

    assert.deepEqual(await readBoardFile(file('{"revision":4,"value":{"a":"é"}}')), {
        revision: 4,
        value: { a: "é" },
    });
    await assert.rejects(readBoardFile(file("not json")), /not JSON/);
    await assert.rejects(readBoardFile(file(new Uint8Array([34, 255, 34]))), /not JSON/);
    await assert.rejects(readBoardFile(file('{"revision":4,"value":[]}')), /not a board file/);
    // A digest in the file must never stand for the person's second tap.
    await assert.rejects(
        readBoardFile(file('{"revision":4,"value":{},"sha256":"abc"}')),
        /more than a revision and a value/,
    );
    await assert.rejects(readBoardFile(file(" ".repeat(990_001))), /991 KB.*990 KB/);
});

test("the made-up board is the same each time, with one sequence", () => {
    const options = { threads: 30, long: 90, now: 1_700_000_000_000 };
    const board = syntheticBoard(options);
    const posts = board.threads.flatMap((each) => [each, ...each.replies]);

    assert.deepEqual(syntheticBoard(options), board);
    assert.equal(new Set(posts.map((each) => each.seq)).size, posts.length);
    assert.equal(board.threads[2]!.replies.length, 90);
});
