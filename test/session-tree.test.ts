import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error: browser module without declarations.
import * as families from "../web/session-tree.js";
const {
    familyIndex,
    ancestorMatches,
    breadcrumb,
    belongsTo,
    descendantCount,
    expandFamilyRows,
    familyAttention,
    folderRoots,
    recentRows,
    SHORTCUT_LIMIT,
    shortcutsMore,
} = families;

const record = (id: number, parent?: number) => ({
    id,
    title: "Record " + id,
    updatedAt: id,
    ...(parent === undefined ? {} : { linkedFrom: { id: parent } }),
});

test("nested families count each visible session once and cap recent shortcuts independently of the family size", () => {
    const sessions = Array.from({ length: 1478 }, (_, i) => ({
        ...record(i, i === 0 || i === 1477 ? undefined : i % 3 === 0 ? 1 : 0),
        archived: i === 3,
        busy: i === 6,
        limited: i === 4 ? 100 : undefined,
    }));
    const tree = familyIndex(sessions);

    assert.equal(familyIndex(sessions), tree);
    assert.equal(descendantCount(tree.nodes.get(0)), 1475);
    assert.equal(belongsTo(tree.nodes.get(3), tree.nodes.get(1)), true);
    assert.equal(belongsTo(tree.nodes.get(1477), tree.nodes.get(0)), false);
    assert.equal(breadcrumb(tree.nodes.get(3)), "Record 0 › Record 1");
    assert.equal(ancestorMatches(tree, "record 1").has(tree.nodes.get(3)), true);
    const counts = familyAttention(tree, (s: { id: number }) =>
        [3, 6].includes(s.id) ? "ask" : s.id === 9 ? "failed" : null,
    );

    assert.deepEqual(counts.get(tree.nodes.get(0)), { waiting: 1, failed: 1 });
    const active = sessions.filter((s) => !s.archived);
    const rows = recentRows(active, tree, [4, 8, 10], 1466);

    assert.deepEqual(
        rows.shortcuts.map((s: { id: number }) => s.id),
        [4, 6, 1466],
    );
    assert.deepEqual(
        rows.candidates.map((s: { id: number }) => s.id),
        [4, 6, 8, 10],
    );
    assert.deepEqual(
        rows.overflow.map((s: { id: number }) => s.id),
        [8, 10],
    );
    assert.equal(rows.roots.length, 2);
});

test("counts skip archived sessions but keep active descendants of archived parents", () => {
    const tree = familyIndex([
        record(0),
        { ...record(1, 0), archived: true },
        record(2, 1),
        { ...record(3, 1), archived: true },
    ]);
    const counts = familyAttention(tree, (s: { id: number }) => (s.id === 1 ? "failed" : "ask"));

    assert.equal(descendantCount(tree.nodes.get(0)), 1);
    assert.equal(descendantCount(tree.nodes.get(1)), 1);
    assert.deepEqual(counts.get(tree.nodes.get(0)), { waiting: 1, failed: 0 });
});

test("a missing parent has no breadcrumb; cycles and deep chains do not lose rows or recurse", () => {
    const sessions = Array.from({ length: 10000 }, (_, i) => record(i, i ? i - 1 : 1));

    sessions.push(record(10000, -1));
    const index = familyIndex(sessions);

    assert.equal(index.roots.length, 2);
    assert.equal(index.order.length, sessions.length);
    assert.equal(breadcrumb(index.nodes.get(10000)), "");
    assert.equal(descendantCount(index.nodes.get(0)), 9999);
    assert.match(breadcrumb(index.nodes.get(9999)), /^… › /);
});

test("expandFamilyRows starts collapsed, draws nested connectors and respects Folders scope", () => {
    const sessions = [
        { ...record(1), cwd: "/a", updatedAt: 100 },
        { ...record(2, 1), cwd: "/a", updatedAt: 90 },
        { ...record(3, 1), cwd: "/a", updatedAt: 80 },
        { ...record(4, 2), cwd: "/a", updatedAt: 70 },
        { ...record(5, 1), cwd: "/b", updatedAt: 60 },
    ];
    const index = familyIndex(sessions);
    const rootRows = [{ session: sessions[0]! }];

    // Starts collapsed cleanly when `expanded` is empty.
    const collapsed = expandFamilyRows(rootRows, index, new Set());

    assert.deepEqual(
        collapsed.map((item: { row: { session: { id: number } } }) => item.row.session.id),
        [1],
    );

    // Expanding parent 1 inserts its 3 direct children newest-first with connector branches.
    const expanded1 = expandFamilyRows(rootRows, index, new Set([1]));

    assert.deepEqual(
        expanded1.map(
            (item: { row: { session: { id: number } }; depth: number; branches: boolean[] }) => [
                item.row.session.id,
                item.depth,
                item.branches,
            ],
        ),
        [
            [1, 0, []],
            [2, 1, [true]],
            [3, 1, [true]],
            [5, 1, [false]],
        ],
    );

    // Expanding nested child 2 draws depth-2 connectors under 2 while keeping parent 1's vertical rail alive.
    const nested = expandFamilyRows(rootRows, index, new Set([1, 2]));

    assert.deepEqual(
        nested.map(
            (item: { row: { session: { id: number } }; depth: number; branches: boolean[] }) => [
                item.row.session.id,
                item.depth,
                item.branches,
            ],
        ),
        [
            [1, 0, []],
            [2, 1, [true]],
            [4, 2, [true, false]],
            [3, 1, [true]],
            [5, 1, [false]],
        ],
    );

    // Folders tab keeps cross-folder child 5 as its own root and only expands same-folder children under 1.
    const fRoots = folderRoots(sessions, index, []);

    assert.deepEqual(
        fRoots.map((s: { id: number }) => s.id),
        [1, 5],
    );
    const sameFolderExpanded = expandFamilyRows(rootRows, index, new Set([1]), {
        sameFolder: true,
    });

    assert.deepEqual(
        sameFolderExpanded.map((item: { row: { session: { id: number } } }) => item.row.session.id),
        [1, 2, 3],
    );

    // Recent shortcuts omit a child that is already visible inside an expanded parent.
    const rCollapsed = recentRows(sessions, index, [], 2, new Set());
    const rExpanded = recentRows(sessions, index, [], 2, new Set([1]));

    assert.deepEqual(
        rCollapsed.shortcuts.map((s: { id: number }) => s.id),
        [2],
    );
    assert.deepEqual(rExpanded.shortcuts, []);
});

test("expanding a large family shows all eligible children inline without duplicate shortcuts", () => {
    const lead = record(1);
    const children = Array.from({ length: 1400 }, (_, i) => ({ ...record(i + 2, 1), busy: true }));
    const shown = [lead, ...children];
    const index = familyIndex([...shown, { ...record(2000, 1), archived: true }, record(2001, 1)]);
    const expanded = new Set([lead.id]);
    const { roots, shortcuts, overflow } = recentRows(shown, index, [2], 3, expanded);
    const rows = expandFamilyRows(
        roots.map((session: typeof lead) => ({ session })),
        index,
        expanded,
        { shownIds: new Set(shown.map((s) => s.id)) },
    );

    assert.deepEqual(shortcuts, []);
    assert.deepEqual(overflow, []);
    assert.deepEqual(
        rows.map((item: { row: { session: typeof lead } }) => item.row.session.id),
        [lead.id, ...children.map((s) => s.id).reverse()],
    );
    assert.deepEqual(rows.at(-1).branches, [false]);
    assert.deepEqual(rows.at(-2).branches, [true]);
});

test("recent shortcuts past the limit are overflow, counted once, and say where +N more goes", () => {
    // Root 1 with working children 2 to 6, newest first; idle child 7; root 8 with a working child 9.
    const sessions = [
        record(1),
        ...[2, 3, 4, 5, 6].map((id) => ({ ...record(id, 1), busy: true })),
        record(7, 1),
        record(8),
        { ...record(9, 8), busy: true },
    ];
    const index = familyIndex(sessions);
    const workers = sessions.filter((s) => s.id >= 2 && s.id <= 6);
    const ids = (list: { id: number }[]) => list.map((s) => s.id);

    const rows = (list: typeof sessions, open: number, expanded?: Set<number>) => {
        const result = recentRows(list, index, [], open, expanded);

        return { shortcuts: ids(result.shortcuts), overflow: ids(result.overflow) };
    };

    assert.equal(SHORTCUT_LIMIT, 2);

    const family = [sessions[0]!, ...workers, sessions[6]!];

    // The root open: two shortcuts, three more.
    assert.deepEqual(rows(family, 1), { shortcuts: [2, 3], overflow: [4, 5, 6] });
    // The fourth worker open: it joins the shortcuts and is not counted again.
    assert.deepEqual(rows(family, 5), { shortcuts: [2, 3, 5], overflow: [4, 6] });
    // An idle child open: a shortcut, but not a candidate.
    assert.deepEqual(rows(family, 7), { shortcuts: [2, 3, 7], overflow: [4, 5, 6] });
    // An expanded parent shows its children inline: neither shortcuts nor overflow.
    assert.deepEqual(rows(family, 1, new Set([1])), { shortcuts: [], overflow: [] });
    assert.deepEqual(rows(sessions, 1, new Set([8])), { shortcuts: [2, 3], overflow: [4, 5, 6] });

    // One lead, all working: that lead's index, filtered to Working.
    assert.deepEqual(shortcutsMore(recentRows(family, index, [], 1).overflow, index, []), {
        scope: "1",
        lead: sessions[0],
        count: 3,
        filter: "working",
    });
    // Two leads: Pinned & working; a pinned idle child and workers: no filter.
    const spread = recentRows(sessions, index, [7], 1).overflow;

    assert.deepEqual(ids(spread), [4, 5, 6, 7, 9]);
    assert.deepEqual(shortcutsMore(spread, index, [7]), {
        scope: "work",
        lead: null,
        count: 5,
        filter: "all",
    });
    // All pinned: filtered to Pinned.
    const idle = [record(10), record(11, 10), record(12, 10), record(13, 11)];
    const idleIndex = familyIndex(idle);
    const pinnedOnly = recentRows(idle, idleIndex, [11, 12, 13], 10).overflow;

    assert.deepEqual(ids(pinnedOnly), [13]);
    assert.equal(shortcutsMore(pinnedOnly, idleIndex, [11, 12, 13]).filter, "pinned");
    assert.equal(shortcutsMore([], index, []), null);
    // An overflow entry absent from the index falls back to itself without throwing.
    const orphan = { ...record(99), busy: true };

    assert.deepEqual(shortcutsMore([orphan], index, []), {
        scope: "99",
        lead: orphan,
        count: 1,
        filter: "working",
    });
});
