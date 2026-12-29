// The session list's module: it stands on what any module gets, and it puts each session where it belongs.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
// @ts-expect-error A browser file, with no types.
import * as families from "../src/server/extensions/pocket-sessions/families.js";
// @ts-expect-error A browser file, with no types.
import * as groups from "../src/server/extensions/pocket-sessions/groups.js";

const folder = new URL("../src/server/extensions/pocket-sessions/", import.meta.url);

interface Session {
    id: number;
    [fact: string]: unknown;
}

/** A session as `core:session-list` gives it. */
const session = (id: number, more: Record<string, unknown> = {}): Session => ({
    id,
    title: `Record ${id}`,
    untitled: false,
    cwd: "/home/u/shop",
    root: "/home/u/shop",
    folder: "shop",
    workspace: null,
    archived: false,
    updatedAt: id,
    endedAt: null,
    model: null,
    parentId: null,
    needsYou: null,
    answered: false,
    unread: false,
    running: Boolean(more.active),
    active: false,
    pinned: false,
    waits: null,
    agents: { working: 0, waiting: 0, failed: 0 },
    ...more,
});
const ids = (list: Session[]) => list.map(({ id }) => id);
const under = (id: number, parentId: number, more = {}) => session(id, { parentId, ...more });
const short = (path: string) => path.replace("/home/u", "~");
const NOT_HELD = { id: null, slot: null, asked: false };

test("the session list's module imports nothing but its own files", () => {
    const files = readdirSync(folder).filter((file) => file.endsWith(".js"));
    const taken = files.flatMap((file) =>
        ts
            .preProcessFile(readFileSync(new URL(file, folder), "utf8"), true, true)
            .importedFiles.map(({ fileName }) => fileName),
    );

    assert.ok(taken.length > 0);
    assert.deepEqual(
        taken.filter((name) => !/^\.\/[a-z]+\.js$/.test(name) || !files.includes(name.slice(2))),
        [],
    );
});

test("open families show their sessions newest first, with the lines of each level", () => {
    const list = [
        session(1, { updatedAt: 100 }),
        under(2, 1, { updatedAt: 90 }),
        under(3, 1, { updatedAt: 80 }),
        under(4, 2, { updatedAt: 70 }),
        under(5, 1, { updatedAt: 60, root: "/home/u/site" }),
    ];
    const nodes = families.familiesOf(list);
    const rows = (expanded: number[], options = {}) =>
        families
            .expandFamilies([list[0]], nodes, new Set(expanded), options)
            .map((item: { session: Session; depth: number; branches: boolean[] }) => [
                item.session.id,
                item.depth,
                item.branches,
            ]);

    assert.equal(families.familiesOf(list), nodes);
    assert.deepEqual(rows([]), [[1, 0, []]]);
    assert.deepEqual(rows([1, 2]), [
        [1, 0, []],
        [2, 1, [true]],
        [4, 2, [true, false]],
        [3, 1, [true]],
        [5, 1, [false]],
    ]);
    // By folder, one in another folder stands by itself.
    assert.deepEqual(ids(families.folderRoots(list, nodes, [])), [1, 5]);
    assert.deepEqual(
        rows([1], { sameFolder: true }).map(([id]: [number]) => id),
        [1, 2, 3],
    );
});

test("deep families do not recurse, and a session says the way to it", () => {
    const list = Array.from({ length: 10_000 }, (_, i) => (i ? under(i, i - 1) : session(0)));
    const nodes = families.familiesOf(list);

    assert.match(families.breadcrumb(nodes.get(9999)), /^… › Record 9995 › /);
    assert.equal(families.breadcrumb(nodes.get(2)), "Record 0 › Record 1");
    assert.equal(families.breadcrumb(nodes.get(0)), "");
    assert.equal(families.isUnder(nodes.get(9999), 0), true);
    assert.equal(families.isUnder(nodes.get(3), 3), false);
    // All under the one whose title matches, and not that one.
    assert.equal(families.underMatches(nodes, "record 9990").size, 9);
});

test("Recent has 2 linked shortcuts and the open one, and says where the rest are", () => {
    const busy = { active: true };
    const family = [session(1), ...[2, 3, 4, 5, 6].map((id) => under(id, 1, busy)), under(7, 1)];

    const rows = (list: Session[], open: number, expanded: number[] = []) => {
        const { shortcuts, overflow } = families.recentRows(
            list,
            families.familiesOf(list),
            open,
            new Set(expanded),
        );

        return [ids(shortcuts), ids(overflow)];
    };

    assert.deepEqual(rows(family, 1), [
        [2, 3],
        [4, 5, 6],
    ]);
    // The open one joins the shortcuts and is not counted again; an idle one was not counted.
    assert.deepEqual(rows(family, 5), [
        [2, 3, 5],
        [4, 6],
    ]);
    assert.deepEqual(rows(family, 7), [
        [2, 3, 7],
        [4, 5, 6],
    ]);
    // Under an open parent they show already.
    assert.deepEqual(rows(family, 5, [1]), [[], []]);

    const more = (list: Session[], overflow: Session[]) =>
        families.shortcutsMore(overflow, families.familiesOf(list));

    assert.deepEqual(more(family, family.slice(3, 6)), {
        ...{ scope: "1", lead: family[0], count: 3, filter: "working" },
    });

    const spread = [...family, session(8), under(9, 8, { pinned: true })];

    assert.deepEqual(more(spread, [spread[3]!, spread[8]!]), {
        ...{ scope: "work", lead: null, count: 2, filter: "all" },
    });
    assert.equal(more(spread, [spread[8]!]).filter, "pinned");
    assert.equal(more(family, []), null);
});

test("Priority puts what waits longest first, and holds the open session where it was", () => {
    const list = [
        session(1, { needsYou: "failed", failed: true, endedAt: 5 }),
        session(2, { needsYou: "ask", waits: { since: 20, calls: 1, card: false } }),
        session(3, { needsYou: "ask", waits: { since: 10, calls: 1, card: false } }),
        // Answered here: it needs nobody, though the list has not heard.
        session(4, {
            ...{ needsYou: "ask", answered: true, active: true },
            waits: { since: 1, calls: 1, card: false },
        }),
        session(5, { unread: true }),
        session(6),
    ];
    const slots = (held: object) =>
        Object.fromEntries(
            groups
                .tabList(list, { tab: "priority", keeps: null, pinned: [], held })
                .groups.map((group: { slot: string; sessions: Session[] }) => [
                    group.slot,
                    ids(group.sessions),
                ]),
        );

    assert.deepEqual(slots(NOT_HELD), {
        ...{ needs: [3, 2, 1], ready: [5], working: [4], quiet: [6] },
    });
    assert.deepEqual(slots({ id: 6, slot: "ready", asked: false }).ready, [5, 6]);
    // A new need moves it all the same, and one that had its call answered leaves.
    assert.deepEqual(slots({ id: 3, slot: "quiet", asked: false }).needs, [3, 2, 1]);
    assert.deepEqual(slots({ id: 6, slot: "needs", asked: true }).quiet, [6]);
    assert.equal(
        groups.tabList(list, { tab: "priority", keeps: null, pinned: [], held: NOT_HELD }).groups[0]
            .detail,
        "2 requests · 1 failure",
    );
});

test("a family in Priority shows 5 under its lead, and Needs you 6 rows until asked for more", () => {
    const ask = { needsYou: "ask", waits: { since: 0, calls: 1, card: false } };
    const list = [session(1), ...Array.from({ length: 8 }, (_, i) => under(i + 2, 1, ask))];
    const { groups: shown } = groups.tabList(list, {
        ...{ tab: "priority", keeps: null, pinned: [], held: NOT_HELD },
    });
    const about = { nodes: families.familiesOf(list), shownIds: new Set(ids(list)) };
    const view = groups.groupView(shown[0], about);

    assert.deepEqual(
        view.items.map(({ kind }: { kind: string }) => kind),
        ["lead", "row", "row", "row", "row", "row", "more"],
    );
    assert.equal(view.items.at(-1).count, 3);
    assert.equal(view.items.at(-1).filter, "attention");

    // Loose ones: the seventh is held back, unless its call is the one that is open.
    const loose = Array.from({ length: 8 }, (_, i) => session(i + 1, ask));
    const flat = groups.tabList(loose, {
        ...{ tab: "priority", keeps: null, pinned: [], held: NOT_HELD },
    }).groups[0];
    const looseAbout = { nodes: families.familiesOf(loose), shownIds: new Set(ids(loose)) };

    assert.equal(groups.groupView(flat, looseAbout).hidden, 2);
    assert.deepEqual(ids(groups.groupView(flat, { ...looseAbout, asking: 8 }).sessions), [
        ...[1, 2, 3, 4, 5, 6, 8],
    ]);
    assert.equal(groups.groupView(flat, { ...looseAbout, all: true }).hidden, 0);
});

test("a search finds titles, folders, words of modules, and the family of a match, a page at most", () => {
    const list = [
        session(1, { title: "Launch plan" }),
        under(2, 1, { title: "Draft" }),
        session(3, { title: "Notes", cwd: "/home/u/launchpad/site" }),
        session(4, { title: "Tagged" }),
        session(5, { title: "Launch, old", archived: true }),
        ...Array.from({ length: 20 }, (_, i) => session(i + 10, { title: `Row ${i}` })),
    ];
    const words = (each: Session) => (each.id === 4 ? ["prelaunch"] : []);
    const matches = (each: Session, needle: string) =>
        groups.isMatch(each, needle, words(each), short);
    const search = (needle: string, more = {}) =>
        groups.searchList(list, { archived: false, needle, keeps: null, matches, ...more });

    assert.deepEqual(ids(search("launch").shown), [4, 3, 2, 1]);
    assert.deepEqual(ids(search("launch", { archived: true }).shown), [5]);
    assert.deepEqual(ids(search("launch", { keeps: (id: number) => id !== 3 }).shown), [4, 2, 1]);
    assert.equal(search("row").shown.length, 20);
    assert.equal(search("row").groups[0].sessions.length, groups.PAGE_SIZE);

    const hit = (at: number) => groups.hitOf(list[at], "launch", words(list[at]!), short);

    assert.equal(hit(0), undefined);
    assert.equal(hit(2), "…/launchpad/site");
    assert.equal(hit(3), "prelaunch");
});

test("the index pages through a family, in order, and keeps to its filter", () => {
    const list = [
        session(1),
        ...Array.from({ length: 30 }, (_, i) => under(i + 2, 1, { active: i % 2 === 0 })),
        session(100),
    ];
    const open = (more: object) =>
        groups.indexList(list, {
            ...{ scope: "1", filter: "all", sort: "new", page: 0, needle: "", keeps: null },
            ...more,
        });

    assert.equal(open({}).shown.length, 30);
    assert.equal(open({}).last, 2);
    assert.deepEqual(ids(open({ page: 2 }).groups[0].sessions), [7, 6, 5, 4, 3, 2]);
    // Past the end is the last page.
    assert.equal(open({ page: 9 }).at, 2);
    assert.equal(open({ sort: "old" }).groups[0].sessions[0].id, 2);
    assert.equal(open({ filter: "working" }).shown.length, 15);
    assert.equal(open({ scope: "all" }).shown.length, 32);
    assert.equal(open({ scope: "work" }).shown.length, 15);
    assert.equal(open({ scope: "attention" }).shown.length, 0);
});
