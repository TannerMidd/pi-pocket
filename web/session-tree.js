// Index only the session list supplied for this person. Pins and filters do not change relationships.
const indices = new WeakMap();

export function familyIndex(sessions) {
    if (indices.has(sessions)) {
        return indices.get(sessions);
    }

    const nodes = new Map(
        sessions.map((session) => [
            session.id,
            { session, parent: null, children: [], start: 0, end: 0, activeKids: 0 },
        ]),
    );

    for (const node of nodes.values()) {
        node.parent = nodes.get(node.session.linkedFrom?.id) ?? null;
    }

    // Cut one edge per cycle. Each parent chain is visited once, even for a very deep family.
    const done = new Set();

    for (const first of nodes.values()) {
        const path = new Set();
        let node = first;

        while (node && !done.has(node)) {
            if (path.has(node)) {
                node.parent = null;
                break;
            }

            path.add(node);
            node = node.parent;
        }

        for (const item of path) {
            done.add(item);
        }
    }

    const roots = [];

    for (const node of nodes.values()) {
        (node.parent?.children ?? roots).push(node);
    }

    const order = [];
    const stack = [...roots].reverse();

    while (stack.length) {
        const node = stack.pop();

        node.start = order.length;
        order.push(node);

        for (let i = node.children.length - 1; i >= 0; i--) {
            stack.push(node.children[i]);
        }
    }

    for (let i = order.length - 1; i >= 0; i--) {
        const node = order[i];

        node.end = node.children.at(-1)?.end ?? i + 1;

        if (node.parent) {
            node.parent.activeKids += node.activeKids + Number(!node.session.archived);
        }
    }

    const index = { nodes, roots, order };

    indices.set(sessions, index);

    return index;
}

export const descendantCount = (node) => node?.activeKids ?? 0;
export const belongsTo = (node, lead) => lead && node.start > lead.start && node.start < lead.end;

export function familyAttention(index, needOf) {
    const counts = new Map();

    for (let i = index.order.length - 1; i >= 0; i--) {
        const node = index.order[i];

        if (!node.parent) {
            continue;
        }

        const parent = counts.get(node.parent) ?? { waiting: 0, failed: 0 };
        const kids = counts.get(node);
        const need = !node.session.archived && needOf(node.session);

        parent.waiting += (kids?.waiting ?? 0) + Number(need === "ask");
        parent.failed += (kids?.failed ?? 0) + Number(need === "failed" || need === "agents");
        counts.set(node.parent, parent);
    }

    return counts;
}

export function ancestorMatches(index, needle) {
    const matched = new Set();

    for (const node of index.order) {
        if (
            node.parent &&
            (matched.has(node.parent) ||
                (node.parent.session.title ?? "New session").toLowerCase().includes(needle))
        ) {
            matched.add(node);
        }
    }

    return matched;
}

export function breadcrumb(node) {
    const names = [];
    let parent = node?.parent;

    while (parent && names.length < 4) {
        names.unshift(parent.session.title ?? "New session");
        parent = parent.parent;
    }

    return [...(parent ? ["…"] : []), ...names].join(" › ");
}

export function atWork(session) {
    const counts = session.subagents ?? {};

    return (
        session.busy ||
        session.limited !== undefined ||
        (counts.working ?? 0) + (counts.waiting ?? 0) > 0 ||
        session.background > 0
    );
}

/** Empty branches array shared by top-level rows so memoized rows keep reference equality. */
export const NO_BRANCHES = Object.freeze([]);

/** Maximum direct children expanded inline under one parent before offering a "+N more" row. */
export const INLINE_FAMILY_LIMIT = 12;

/** Direct active children of `parentNode` eligible to expand inline under it, newest first. */
export function inlineDirectChildren(
    parentNode,
    { shownIds = null, sameFolder = false, exclude = null } = {},
) {
    if (!parentNode) {
        return [];
    }

    return parentNode.children
        .filter(
            (child) =>
                !child.session.archived &&
                (exclude === null || !exclude.has(child.session.id)) &&
                (shownIds === null || shownIds.has(child.session.id)) &&
                (!sameFolder || child.session.cwd === parentNode.session.cwd),
        )
        .sort((a, b) => b.session.updatedAt - a.session.updatedAt || b.session.id - a.session.id);
}

/**
 * Expand rows whose ids are in `expanded` by inserting their direct active children (up to `limit` per parent)
 * with tree connector descriptors (`branches`: array of booleans indicating whether each ancestor level continues).
 * Families start collapsed when `expanded` is empty.
 */
export function expandFamilyRows(
    rows,
    index,
    expanded,
    { shownIds = null, sameFolder = false, limit = INLINE_FAMILY_LIMIT, exclude = null } = {},
) {
    const out = [];
    const seen = new Set(rows.map((row) => row.session.id));

    if (exclude) {
        for (const id of exclude) {
            seen.add(id);
        }
    }

    const appendChildren = (parentNode, parentBranches) => {
        const direct = inlineDirectChildren(parentNode, { shownIds, sameFolder, exclude: seen });

        if (direct.length === 0) {
            return;
        }

        const shown = direct.slice(0, limit);
        const overflow = direct.length - shown.length;

        for (let i = 0; i < shown.length; i++) {
            const child = shown[i];
            const hasMore = i < shown.length - 1 || overflow > 0;
            const branches = [...parentBranches, hasMore];

            seen.add(child.session.id);
            out.push({
                kind: "row",
                row: { session: child.session },
                depth: Math.min(branches.length, 3),
                branches,
                crumb: "",
            });

            if (expanded.has(child.session.id)) {
                appendChildren(child, branches);
            }
        }

        if (overflow > 0) {
            const branches = [...parentBranches, false];

            out.push({
                kind: "more",
                lead: parentNode.session,
                count: overflow,
                filter: "all",
                // The first one left out: its index opens at it.
                first: direct[shown.length].session.id,
                depth: Math.min(branches.length, 3),
                branches,
            });
        }
    };

    for (const row of rows) {
        out.push({ kind: "row", row, depth: 0, branches: NO_BRANCHES, crumb: "" });

        if (expanded.size > 0 && expanded.has(row.session.id)) {
            const node = index.nodes.get(row.session.id);

            if (node) {
                appendChildren(node, NO_BRANCHES);
            }
        }
    }

    return out;
}

/** Whether `node` is currently rendered inline inside an expanded ancestor (within each level's `limit`). */
export function isExpandedInTree(
    node,
    expanded,
    { shownIds = null, sameFolder = false, limit = INLINE_FAMILY_LIMIT } = {},
) {
    if (!node?.parent || expanded.size === 0) {
        return false;
    }

    let current = node;

    while (current.parent) {
        if (sameFolder && current.parent.session.cwd !== current.session.cwd) {
            return false;
        }

        if (!expanded.has(current.parent.session.id)) {
            return false;
        }

        const direct = inlineDirectChildren(current.parent, { shownIds, sameFolder });

        if (!direct.slice(0, limit).some((child) => child.session.id === current.session.id)) {
            return false;
        }

        current = current.parent;
    }

    return true;
}

/** Top-level rows for the Folders tab: roots, pinned sessions, and linked sessions in a different folder from their parent. */
export function folderRoots(shown, index, pins) {
    const pinned = new Set(pins);
    const shownIds = new Set(shown.map((s) => s.id));

    return shown.filter((s) => {
        if (pinned.has(s.id)) {
            return true;
        }

        const parent = index.nodes.get(s.id)?.parent;

        return !parent || !shownIds.has(parent.session.id) || parent.session.cwd !== s.cwd;
    });
}

/** How many pinned or working linked sessions Recent shows as shortcuts; the rest are "+N more". */
export const SHORTCUT_LIMIT = 2;

/**
 * Recent's rows: the first `SHORTCUT_LIMIT` pinned or working linked sessions, plus a selected child not already shown
 * (`shortcuts`), the other pinned or working ones (`overflow`), and all ordinary roots. One shown inside an expanded
 * parent is in neither.
 */
export function recentRows(shown, index, pins, open, expanded = null) {
    const pinned = new Set(pins);
    const shownIds = new Set(shown.map((s) => s.id));
    const linked = shown.filter((s) => index.nodes.get(s.id)?.parent);
    const candidates = linked.filter((s) => pinned.has(s.id) || atWork(s));
    const hiddenByExpand = (s) =>
        expanded && isExpandedInTree(index.nodes.get(s.id), expanded, { shownIds });
    const eligible = candidates.filter((s) => !hiddenByExpand(s));
    const shortcuts = eligible.slice(0, SHORTCUT_LIMIT);
    const current = linked.find((s) => s.id === open);

    if (current && !shortcuts.includes(current) && !hiddenByExpand(current)) {
        shortcuts.push(current);
    }

    return {
        shortcuts,
        overflow: eligible.filter((s) => !shortcuts.includes(s)),
        candidates,
        roots: shown.filter((s) => !index.nodes.get(s.id)?.parent),
    };
}

/**
 * Where Recent's "+N more" shortcuts go: the family index of their lead when they share one, else Pinned & working;
 * filtered to Working or Pinned when all of them are. `null` with no overflow.
 */
export function shortcutsMore(overflow, index, pins) {
    if (overflow.length === 0) {
        return null;
    }

    const pinned = new Set(pins);
    const leads = new Set(
        overflow.map((s) => {
            let node = index.nodes.get(s.id);

            if (!node) {
                return s;
            }

            while (node.parent) {
                node = node.parent;
            }

            return node.session;
        }),
    );
    const lead = leads.size === 1 ? [...leads][0] : null;

    return {
        scope: lead ? String(lead.id) : "work",
        lead,
        count: overflow.length,
        filter: overflow.every((s) => atWork(s))
            ? "working"
            : overflow.every((s) => pinned.has(s.id))
              ? "pinned"
              : "all",
    };
}
