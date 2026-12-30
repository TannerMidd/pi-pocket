// Deterministic client transitions only. Real browser input and host lifecycle belong to the demo.
import test from "node:test";
import assert from "node:assert/strict";
import { useLiveText } from "./live-text-client.js";

const noteId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const sample = "aa bb cc dd";
const click = { type: "click", isTrusted: true };
const span = (start, end, insertLen) => ({ start, end, insertLen });
const read = (rev, text, last = null) => ({ noteId, rev, text, last });
const direct = (rev, applied) => ({ result: "direct", rev, applied });
const disjoint = (text, applied, intervening) => ({
    result: "disjoint",
    rev: 2,
    text,
    applied,
    intervening,
});

function target() {
    const handlers = new Map();

    return {
        addEventListener(type, run, { signal }) {
            handlers.set(type, run);
            signal.addEventListener("abort", () => handlers.delete(type));
        },
        fire(type, data) {
            handlers.get(type)?.({ type, isTrusted: true, ...data });
        },
    };
}

function setup(t) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    globalThis.window = target();
    globalThis.document = target();
    const drafts = new Map();
    const who = { id: "A", role: "owner" };
    const calls = [];
    const el = {
        ...target(),
        tagName: "TEXTAREA",
        isConnected: true,
        getClientRects: () => [1],
        setSelectionRange(start, end = start, direction = "none") {
            Object.assign(this, {
                selectionStart: start,
                selectionEnd: end,
                selectionDirection: direction,
            });
        },
    };

    el.setSelectionRange(0);
    const page = {
        calls,
        el,
        who,
        source: 3,
        field: "x.test.live-note",
        tick: (ms) => t.mock.timers.tick(ms),
        mount() {
            const pocket = {
                me: () => who,
                conversationId: () => page.source,
                onConversation(fn) {
                    page.changed = fn;

                    return () => {};
                },
                onDispose(fn) {
                    page.retire = fn;
                },
                useRef: (current) => ({ current }),
                useState: () => [
                    null,
                    (state) => {
                        page.state = state;
                    },
                ],
                useLayoutEffect(fn) {
                    page.close = fn();
                },
                api(path, body, { signal }) {
                    const query = Object.fromEntries(new URLSearchParams(path.split("?")[1]));
                    const mount = body?.mount ?? query.mount;

                    return new Promise((resolve, reject) => {
                        calls.push({
                            path,
                            query,
                            body,
                            signal,
                            ok: async (data) => {
                                resolve({ mount, ...data });
                                await Promise.resolve();
                            },
                            fail: async (status) => {
                                reject({ status });
                                await Promise.resolve();
                            },
                        });
                    });
                },
            };

            useLiveText({
                pocket,
                actorId: who.id,
                conversationId: page.source,
                fieldRef: { current: el },
                field: page.field,
                limit: 100,
                routePrefix: "live-note",
                useDraft(key) {
                    return [
                        drafts.get(key),
                        (value) => {
                            page.draft = structuredClone(value);
                            drafts.set(key, page.draft);
                        },
                    ];
                },
            });
        },
        async open(text = sample) {
            page.state.start(click);
            await calls.at(-1).ok(read(0, text));
            assert.equal(page.state.phase, "live");
        },
        type(start, end, insert, inputType = "insertText", data = insert) {
            el.setSelectionRange(start, end);
            el.fire("beforeinput", { inputType, data });
            el.value = el.value.slice(0, start) + insert + el.value.slice(end);
            el.setSelectionRange(start + insert.length);
            el.fire("input", { inputType, data });
        },
        get posts() {
            return calls.filter((c) => c.body);
        },
        get last() {
            return calls.at(-1);
        },
        get selection() {
            return [el.selectionStart, el.selectionEnd, el.selectionDirection];
        },
    };

    page.mount();
    t.after(() => {
        page.close();
        delete globalThis.window;
        delete globalThis.document;
    });

    return page;
}

test("off and missing never poll; stale generations, actor and note cannot answer a fresh opening", async (t) => {
    const p = setup(t);

    p.state.start({ ...click, isTrusted: false });
    p.tick(30000);
    assert.equal(p.calls.length, 0);
    p.state.start(click);
    const old = p.last;

    assert.deepEqual(old.query, {
        v: "1",
        source: "3",
        field: p.field,
        actor: "A",
        mount: old.query.mount,
    });
    p.state.stop(click);
    p.state.start(click);
    assert.notEqual(p.last.query.mount, old.query.mount);
    await old.ok(read(4, "old"));
    assert.equal(p.el.value, "");
    await p.last.ok({ ...read(0, ""), noteId: null });
    p.tick(9000);
    assert.equal(p.calls.length, 2);
    assert.equal(p.state.phase, "missing");
    assert.equal(p.state.enabled, false);
    await p.open();
    p.type(0, 2, "A");
    p.who.id = "B";
    p.tick(300);
    assert.equal(p.el.value, "");
    assert.equal(p.draft, null);
    assert.equal(p.posts.length, 0);
    p.close();
    p.mount();
    await p.open();
    p.tick(3000);
    await p.last.ok({ ...read(1, "other"), noteId: crypto.randomUUID() });
    assert.equal(p.el.value, "");
    assert.equal(p.state.phase, "denied");
});

test("one burst: deletion by caret, replacement, paste, adjacent typing; no-op is not sent", async (t) => {
    const p = setup(t);

    await p.open("a🙂aa");
    p.el.setSelectionRange(3);
    p.el.fire("beforeinput", { inputType: "deleteContentBackward" });
    p.el.value = "aaa";
    p.el.setSelectionRange(1);
    p.el.fire("input", { inputType: "deleteContentBackward" });
    p.type(1, 2, "aa");
    p.type(2, 3, "\n!!", "insertFromPaste", "\r\n!!");
    p.type(5, 5, "X");
    p.tick(299);
    assert.equal(p.posts.length, 0);
    p.tick(1);
    const body = p.last.body;

    assert.deepEqual(body, {
        v: 1,
        field: p.field,
        source: 3,
        actor: "A",
        noteId,
        baseRev: 0,
        mount: p.calls[0].query.mount,
        opId: body.opId,
        mode: "edit",
        start: 1,
        end: 4,
        insert: "a\n!!X",
    });
    await p.last.ok(direct(1, span(1, 4, 5)));
    p.type(0, 0, "z");
    p.type(0, 1, "", "deleteContentForward", null);
    p.tick(300);
    assert.equal(p.state.dirty, false);
    assert.equal(p.posts.length, 1);
});

test("hard deadline and second jump fail closed; a late success cannot clear review", async (t) => {
    const p = setup(t);

    await p.open();

    for (let i = 0; i < 5; i++) {
        p.type(i, i, "q");
        p.tick(200);
    }

    assert.equal(p.last.body.insert, "qqqqq");
    const first = p.last;

    p.type(6, 6, "x");
    p.type(11, 11, "y");
    const retained = p.el.value;

    await first.ok(direct(1, span(0, 0, 5)));
    await p.last.ok(read(1, "qqqqq" + sample));
    assert.equal(p.state.phase, "conflict");
    assert.equal(p.el.value, retained);
    assert.equal(p.posts.length, 1);
    p.state.resolve(click);
    assert.deepEqual(
        [p.last.body.baseRev, p.last.body.insert, p.last.body.mode],
        [1, retained, "resolve"],
    );
    await p.last.fail(409);
    await p.last.ok(read(2, "another version"));
    assert.equal(p.state.latest.text, "another version");
    p.state.useLatest(click);
    assert.equal(p.el.value, "another version");
    assert.equal(p.posts.length, 2);
});

for (const [order, own, tail, answer, moved, expected, final, offset] of [
    [
        "left",
        [0, 2, "A++"],
        3,
        disjoint("A++ bb CCCC dd", span(0, 2, 3), span(6, 8, 4)),
        [5, 7],
        [5, 7],
        "A++! bb CCCC dd",
        3,
    ],
    [
        "right",
        [6, 8, "C"],
        7,
        disjoint("Alpha bb C dd", span(9, 11, 1), span(0, 2, 5)),
        [3, 5],
        [6, 8],
        "Alpha bb C! dd",
        10,
    ],
]) {
    test(`disjoint ${order}: map remote through request and tail, then moved backward selection`, async (t) => {
        const p = setup(t);

        await p.open();
        p.type(...own);
        p.tick(300);
        const first = p.last;

        p.type(tail, tail, "!");
        p.el.setSelectionRange(...moved, "backward");
        p.tick(450);
        await first.ok(answer);
        assert.equal(p.el.value, final);
        assert.deepEqual(p.selection, [...expected, "backward"]);
        assert.equal(p.last.body.start, offset);
        assert.equal(p.last.body.baseRev, 2);
        await p.last.ok(direct(3, span(offset, offset, 1)));
        assert.equal(p.state.dirty, false);
    });
}

test("direct held across a local jump cancels the old GET and requests a fresh one", async (t) => {
    const p = setup(t);

    await p.open();
    p.tick(3000);
    const oldRead = p.last;

    p.type(0, 2, "A");
    p.type(5, 7, "C");
    const first = p.last;

    assert.equal(oldRead.signal.aborted, true);
    await oldRead.ok(read(7, "late"));
    assert.equal(p.el.value, "A bb C dd");
    await first.ok(direct(1, span(0, 2, 1)));
    p.tick(300);
    assert.equal(p.last.body.start, 5);
    await p.last.ok(direct(2, span(5, 7, 1)));
    p.tick(200);
    assert.equal(p.last.query.noteId, noteId);
    await p.last.ok(read(3, "AAA bb C dd", { fromRev: 2, toRev: 3, ...span(0, 1, 3) }));
    assert.equal(p.el.value, "AAA bb C dd");
    assert.equal(p.el.selectionStart, 8);
});

for (const [why, edit, revision, last] of [
    ["touch", [2, 2, "X"], 1, span(0, 2, 3)],
    ["overlap", [0, 1, "X"], 1, span(0, 2, 3)],
    ["gap", [6, 8, "X"], 2, span(0, 2, 3)],
    ["bad evidence", [6, 8, "X"], 1, span(0, 2, 6)],
]) {
    test(`GET with pending: ${why} keeps the exact local value`, async (t) => {
        const p = setup(t);

        await p.open();
        p.tick(3000);
        p.type(...edit);
        const local = p.el.value;

        await p.last.ok(
            read(revision, "aaa bb cc dd", { ...last, fromRev: revision - 1, toRev: revision }),
        );
        p.tick(500);
        assert.equal(p.state.phase, "conflict");
        assert.equal(p.el.value, local);
        assert.equal(p.posts.length, 0);
    });
}

test("repeat after lost direct response preserves the tail; retries use the identical body", async (t) => {
    const p = setup(t);

    await p.open();
    p.type(0, 2, "A");
    p.tick(300);
    const original = p.last.body;

    await p.last.fail(503);
    p.type(1, 1, "!");
    p.tick(500);
    assert.equal(p.last.body, original);
    await p.last.ok({
        result: "repeat",
        rev: 1,
        text: "A bb cc dd",
        directRepeat: true,
        applied: span(0, 2, 1),
    });
    assert.equal(p.last.body.start, 1);
    assert.equal(p.last.body.insert, "!");
    assert.equal(p.el.value, "A! bb cc dd");
});

for (const tail of [false, true]) {
    test(`lost disjoint response ${tail ? "with" : "without"} tail never guesses a location`, async (t) => {
        const p = setup(t);

        await p.open();
        p.type(0, 2, "A");
        p.tick(300);
        await p.last.fail(0);
        p.tick(500);

        if (tail) {
            p.type(1, 1, "!");
        }

        await p.last.ok({
            result: "repeat",
            rev: 2,
            text: "A bb C dd",
            directRepeat: false,
            applied: span(0, 2, 1),
        });

        if (tail) {
            assert.equal(p.el.value, "A! bb cc dd");
            assert.equal(p.state.phase, "conflict");
        } else {
            assert.equal(p.el.value, "A bb C dd");
            p.el.fire("focus");
            p.el.fire("select");
            p.el.fire("keydown", { key: "x" });
            assert.equal(p.el.readOnly, true);
            p.el.fire("keydown", { key: "ArrowLeft" });
            assert.equal(p.el.readOnly, false);
        }
    });
}

test("exhaustion stops at 3 and stale read advice stops even the poll", async (t) => {
    const p = setup(t);

    await p.open();
    p.type(0, 2, "A");
    p.tick(300);

    for (const delay of [500, 1000, 0]) {
        await p.last.fail(502);
        p.tick(delay);
    }

    assert.equal(p.posts.length, 3);
    assert.ok(p.posts.every(({ body }) => body === p.posts[0].body));
    assert.equal(p.state.phase, "conflict");
    await p.last.fail(409);
    p.tick(60000);
    assert.equal(p.calls.length, 5);
    assert.equal(p.state.phase, "denied");
});

for (const status of [403, 409, 413]) {
    test(`POST ${status} preserves the field and does not retry`, async (t) => {
        const p = setup(t);

        await p.open();
        p.type(0, 2, "A");
        p.tick(300);
        await p.last.fail(status);

        if (status === 403) {
            assert.equal(p.state.phase, "denied");
            assert.equal(p.el.readOnly, true);
            assert.equal(p.calls.length, 2);
        } else {
            await p.last.ok(read(3, "Latest"));
            assert.equal(p.state.phase, "conflict");
            assert.equal(p.state.canResolve, status !== 413);
        }

        p.tick(9000);
        assert.equal(p.el.value, "A bb cc dd");
        assert.equal(p.posts.length, 1);
    });
}

test("dirty remount restores only a local copy; a different source or field sees nothing", async (t) => {
    const p = setup(t);

    await p.open();
    p.type(0, 2, "A");
    p.tick(300);
    const old = p.last;

    p.retire();
    p.close();
    p.mount();
    assert.deepEqual(Object.keys(p.draft).sort(), [
        "ackedRev",
        "conflict",
        "dirty",
        "localText",
        "noteId",
    ]);
    assert.equal(old.signal.aborted, true);
    await old.ok(direct(1, span(0, 2, 1)));
    await p.last.ok(read(2, "another revision"));
    p.tick(5000);
    assert.equal(p.state.enabled, false);
    assert.equal(p.el.readOnly, true);
    assert.equal(p.el.value, "A bb cc dd");
    p.state.resolve(click);
    assert.equal(p.posts.length, 1);
    p.close();
    p.source++;
    p.mount();
    assert.equal(p.el.value, "");
    p.close();
    p.source--;
    p.field = "x.test.other";
    p.mount();
    assert.equal(p.el.value, "");
});

test("composition waits for its last input and defers the acknowledgement, then rebases once", async (t) => {
    const p = setup(t);

    await p.open();
    p.type(6, 8, "C");
    p.tick(300);
    p.el.fire("compositionstart");
    p.type(7, 7, "z", "insertCompositionText");
    await p.last.ok(disjoint("Alpha bb C dd", span(9, 11, 1), span(0, 2, 5)));
    p.tick(2000);
    assert.equal(p.posts.length, 1);
    assert.equal(p.el.value, "aa bb Cz dd");
    p.el.fire("compositionend", { data: "文" });
    p.type(7, 8, "文", "insertCompositionText");
    p.tick(0);
    assert.equal(p.el.value, "Alpha bb C文 dd");
    p.tick(300);
    assert.equal(p.last.body.insert, "文");
    assert.equal(p.last.body.start, 10);
});

for (const kind of ["undo", "caret", "known data", "split surrogate", "composition", "untrusted"]) {
    test(`unverified ${kind} stops without diffing or losing text`, async (t) => {
        const p = setup(t);

        await p.open("aaaa🙂");
        const inputType =
            kind === "undo"
                ? "historyUndo"
                : kind === "composition"
                  ? "insertCompositionText"
                  : "insertText";

        p.el.setSelectionRange(kind === "split surrogate" ? 5 : 2);

        if (kind === "composition") {
            p.el.fire("compositionstart");
        }

        p.el.fire("beforeinput", { inputType, data: kind === "known data" ? "x" : "a" });
        p.el.value = kind === "composition" ? "baaaa🙂" : "aaaaa🙂";
        p.el.setSelectionRange(kind === "caret" ? 1 : 3);
        p.el.fire("input", { inputType, data: "a", isTrusted: kind !== "untrusted" });

        if (kind === "composition") {
            p.el.fire("compositionend", { data: "a" });
        }

        p.tick(0);
        p.tick(900);
        assert.equal(p.state.phase, "conflict");
        assert.equal(p.el.value, p.draft.localText);
        assert.equal(p.posts.length, 0);
    });
}

test("GET maps the tail and a moved selection independently; stale reads are inert", async (t) => {
    const p = setup(t);

    await p.open();
    p.tick(3000);
    p.type(9, 11, "D");
    p.el.setSelectionRange(0, 2, "backward");
    await p.last.ok(read(1, "aa BBB cc dd", { fromRev: 0, toRev: 1, ...span(3, 5, 3) }));
    assert.equal(p.el.value, "aa BBB cc D");
    assert.deepEqual(p.selection, [0, 2, "backward"]);
    p.tick(300);
    assert.equal(p.last.body.start, 10);
    await p.last.ok(direct(2, span(10, 12, 1)));
    p.tick(200);
    await p.last.ok(read(1, "stale"));
    assert.equal(p.el.value, "aa BBB cc D");
    assert.equal(p.state.rev, 2);
});

for (const why of ["tail", "selection"]) {
    test(`acknowledged disjoint request but remote touches ${why}: freeze, review, resolve`, async (t) => {
        const p = setup(t);

        await p.open();
        p.type(0, 2, "A");
        p.tick(300);
        const offset = why === "tail" ? 5 : 1;

        p.type(offset, offset, "X");

        if (why === "selection") {
            p.el.setSelectionRange(6, 8, "backward");
        }

        const local = p.el.value;

        await p.last.ok(disjoint("A bb C dd", span(0, 2, 1), span(6, 8, 1)));
        assert.equal(p.state.phase, "conflict");
        assert.equal(p.el.value, local);
        assert.equal(p.last.body, undefined);
        await p.last.ok(read(2, "A bb C dd"));
        p.type(0, local.length, "A bb C dd");
        p.state.resolve(click);
        assert.equal(p.posts.length, 1);
        p.type(0, 1, "Both");
        p.state.resolve(click);
        assert.equal(p.last.body.mode, "resolve");
        await p.last.ok(direct(3, span(0, 9, 12)));
        assert.equal(p.state.phase, "live");
        assert.equal(p.state.dirty, false);
    });
}

test("visible-only poll, reconnect backoff and cancellation before flush", async (t) => {
    const p = setup(t);

    await p.open();
    document.hidden = true;
    p.tick(3000);
    assert.equal(p.calls.length, 1);
    document.hidden = false;
    document.fire("visibilitychange");
    await p.last.fail(0);
    window.fire("online");
    p.tick(1499);
    assert.equal(p.calls.length, 2);
    p.tick(1);
    assert.equal(p.calls.length, 3);
    p.type(0, 2, "A");
    p.state.stop(click);
    p.tick(30000);
    assert.equal(p.posts.length, 0);
    assert.equal(p.state.enabled, false);
});
