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
    INLINE_FAMILY_LIMIT,
    recentRows,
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

test("expandFamilyRows starts collapsed, draws nested connectors when expanded, caps at INLINE_FAMILY_LIMIT, and respects Folders scope", () => {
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

    // Large family caps inline children at INLINE_FAMILY_LIMIT and appends a "+N more" item with a closing elbow.
    const many = [
        record(100),
        ...Array.from({ length: INLINE_FAMILY_LIMIT + 5 }, (_, i) => ({
            ...record(200 + i, 100),
            updatedAt: 500 + i,
        })),
    ];
    const manyIndex = familyIndex(many);
    const capped = expandFamilyRows([{ session: many[0]! }], manyIndex, new Set([100]));

    assert.equal(capped.length, 1 + INLINE_FAMILY_LIMIT + 1);
    assert.equal(capped.at(-1).kind, "more");
    assert.equal(capped.at(-1).count, 5);
    assert.deepEqual(capped.at(-1).branches, [false]);
    assert.deepEqual(capped.at(-2).branches, [true]);

    // Recent shortcuts omit a child that is already visible inside an expanded parent.
    const rCollapsed = recentRows(sessions, index, [], 2, new Set());
    const rExpanded = recentRows(sessions, index, [], 2, new Set([1]));

    assert.deepEqual(
        rCollapsed.shortcuts.map((s: { id: number }) => s.id),
        [2],
    );
    assert.deepEqual(rExpanded.shortcuts, []);
});
