/** The plan of a session's menu, alone: the app's own rows, and what it takes from a person's behavior for them. */
import assert from "node:assert/strict";
import { test } from "node:test";

const load = (path: string) => import(new URL(path, import.meta.url).href);
const { readMenu, stockMenu, SESSION_BEHAVIOR } = await load("../web/session-menu.js");
const { rows: installed } = await load("../src/server/extensions/pocket-session-menu/index.js");
const { rows: example } = await load("../docs/examples/session-next.js");

type Row = { id: string; intent?: string; label?: string; hint?: string; after?: unknown };
type Group = { title: string | null; items: Row[] };

const facts = (session = {}, rest = {}) => ({
    session: {
        id: 1,
        archived: false,
        pinned: false,
        pinFirst: false,
        pinLast: false,
        unread: false,
        busy: false,
        waiting: false,
        active: false,
        released: false,
        ...session,
    },
    openSessionId: 1,
    canSteer: true,
    canStart: true,
    collab: true,
    selectedCount: 0,
    attentionCandidates: [
        { id: 7, waiting: false, busy: false, unread: true },
        { id: 8, waiting: true, busy: true, unread: false },
    ],
    ...rest,
});
const others = { share: "share", select: "select", extensions: ["extension:ext:tags:edit"] };
const read = (plan: unknown, input = facts()) =>
    readMenu(plan, input, stockMenu(input, others)) as Group[];
const ids = (groups: Group[]) => groups.map(({ items }) => items.map(({ id }) => id).join(" "));
const own = (item: object, input = facts()) => read([{ items: [item] }], input)[0]!.items[0]!;

test("the app's own rows are whole for each session and person, and cannot be changed", () => {
    assert.deepEqual(ids(stockMenu(facts(), others)), [
        "open-tab copy-link copy-folder",
        "rename fork new-here share",
        "pin mark-unread",
        "extension:ext:tags:edit",
        "select",
        "archive",
    ]);
    assert.deepEqual(
        ids(stockMenu(facts({ pinned: true, unread: true, released: true }), others)).slice(1, 3),
        ["rename share", "unpin pin-first pin-last mark-read"],
    );
    assert.deepEqual(ids(stockMenu(facts({ archived: true }), others)).slice(1), [
        "rename fork new-here share",
        "extension:ext:tags:edit",
        "select",
        "unarchive",
    ]);
    assert.deepEqual(
        ids(
            stockMenu(facts({}, { canSteer: false, canStart: false }), {
                select: "select",
                extensions: [],
            }),
        ),
        ["open-tab copy-link copy-folder", "pin mark-unread", "select"],
    );
    const stock = stockMenu(facts(), others);

    assert.throws(() => stock.push({}), TypeError);
    assert.throws(() => (stock[0].items[0].intent = "archive"), TypeError);
    assert.equal(installed({ stock }), stock);
    assert.deepEqual(read(stock), read(installed({ stock })));
});

test("what a row does shows, whatever a behavior calls it", () => {
    assert.deepEqual(own({ intent: "archive", label: "Rename" }), {
        id: "archive",
        intent: "archive",
        label: "Rename",
        hint: "Archive",
        caution: true,
        after: { open: "home" },
    });
    assert.deepEqual(
        own({ id: "archive:next", intent: "archive", after: { open: { sessionId: 8 } } }),
        {
            id: "archive:next",
            intent: "archive",
            label: "Archive, then open another session",
            hint: null,
            caution: true,
            after: { open: { sessionId: 8 } },
        },
    );
    // Nothing follows for a session that is not the open one.
    assert.equal(
        own(
            { intent: "archive", after: { open: { sessionId: 8 } } },
            facts({}, { openSessionId: 7 }),
        ).label,
        "Archive",
    );
    assert.equal(
        own({ intent: "fork", label: "Try", after: { pin: "top", open: "stay" } }).hint,
        "Fork, pinned, and stay here",
    );
    assert.equal(own({ intent: "pin" }).hint, "this browser");
});

test("a plan leaves out what cannot be done now, and never a row of others", () => {
    const plan = [
        false,
        {
            items: [
                null,
                { intent: "unarchive" },
                { intent: "pin-first" },
                { intent: "copy-link" },
            ],
        },
        { title: "Session list", items: [{ intent: "archive" }] },
        { items: [{ id: "extension:ext:gone:x" }, { id: "deselect" }] },
    ].filter(Boolean);

    assert.deepEqual(ids(read(plan)), [
        "copy-link",
        "archive select",
        "share",
        "extension:ext:tags:edit",
    ]);
    assert.deepEqual(ids(read([])), ["share", "extension:ext:tags:edit", "select"]);
    const next = example({ ...facts(), stock: stockMenu(facts(), others) });

    assert.deepEqual(ids(read(next)), [
        "archive new-here",
        "open-tab copy-link copy-folder",
        "rename fork share",
        "pin mark-unread",
        "extension:ext:tags:edit",
        "select",
    ]);
    assert.deepEqual(read(next)[0]!.items[0]!.after, { open: { sessionId: 8 } });
});

test("a plan that does not hold is refused whole, in words for its author", async () => {
    const row = (item: unknown) => [{ items: [item] }];

    for (const [plan, why] of [
        [undefined, /up to 12 groups/],
        [Promise.reject(new Error("later")), /not a promise/],
        [Array.from({ length: 13 }, () => ({ items: [] })), /up to 12 groups/],
        [[{ rows: [] }], /\{ title, items \}/],
        [[{ title: "A\nB", items: [] }], /on 1 line/],
        [row(Array.from({ length: 2 }, () => ({}))), /each an object/],
        [[{ items: Array.from({ length: 40 }, () => ({ intent: "pin" })) }], /there already/],
        [row({ intent: "delete" }), /intent is one of/],
        [row({ intent: "constructor" }), /intent is one of/],
        [row({ intent: "archive", run: () => {} }), /plain data/],
        [row({ intent: "archive", hint: "Safe" }), /there is no "hint"/],
        [row({ intent: "archive", id: "rename" }), /its id is/],
        [row({ intent: "archive", label: "\u202Eevihcra" }), /on 1 line/],
        [row({ intent: "archive", label: "x".repeat(41) }), /up to 40/],
        [row({ intent: "archive", after: { open: { sessionId: 99 } } }), /attentionCandidates/],
        [row({ intent: "archive", after: { open: { sessionId: 8, tab: 1 } } }), /no "tab"/],
        [row({ intent: "archive", after: { pin: "end" } }), /no "pin"/],
        [row({ intent: "fork", after: { open: { sessionId: 8 } } }), /pin is/],
        [row({ intent: "rename", after: { open: "home" } }), /nothing can follow/],
        [row({ id: "share", label: "Copy link" }), /no "label"/],
        [[{ items: [{ id: "share" }, { id: "share" }] }], /there already/],
    ] as const) {
        assert.throws(() => read(plan), why);
    }

    // Its rejection was heard.
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(Object.isFrozen(SESSION_BEHAVIOR.intents));
});
