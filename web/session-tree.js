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

export function atWork(session) {
    const counts = session.subagents ?? {};

    return (
        session.busy ||
        session.limited !== undefined ||
        (counts.working ?? 0) + (counts.waiting ?? 0) > 0 ||
        session.background > 0
    );
}

/** The sessions that stand at the top in a list by folder: roots, and those in a different folder from their parent. */
export function folderRoots(shown, index, folderOf) {
    const shownIds = new Set(shown.map((s) => s.id));

    return shown.filter((s) => {
        const parent = index.nodes.get(s.id)?.parent;

        return (
            !parent || !shownIds.has(parent.session.id) || folderOf(parent.session) !== folderOf(s)
        );
    });
}

/** How many pinned or working linked sessions stand before the roots. */
const SHORTCUT_LIMIT = 2;

/** The order of the numbered sessions: the first pinned or working linked ones, the open one, and all ordinary roots. */
export function recentRows(shown, index, pins, open) {
    const pinned = new Set(pins);
    const linked = shown.filter((s) => index.nodes.get(s.id)?.parent);
    const shortcuts = linked.filter((s) => pinned.has(s.id) || atWork(s)).slice(0, SHORTCUT_LIMIT);
    const current = linked.find((s) => s.id === open);

    if (current && !shortcuts.includes(current)) {
        shortcuts.push(current);
    }

    return { shortcuts, roots: shown.filter((s) => !index.nodes.get(s.id)?.parent) };
}
