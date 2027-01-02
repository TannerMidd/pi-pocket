// Which session started which, as the list shows it. Reads the facts of `core:session-list` and nothing of the page.

const trees = new WeakMap();

/** Each session by id, as `{ session, parent, children }`. The app's `parentId` is only of a session in the list. */
export function familiesOf(sessions) {
    let nodes = trees.get(sessions);

    if (nodes === undefined) {
        nodes = new Map(
            sessions.map((session) => [session.id, { session, parent: null, children: [] }]),
        );

        for (const node of nodes.values()) {
            node.parent = nodes.get(node.session.parentId) ?? null;
            node.parent?.children.push(node);
        }

        trees.set(sessions, nodes);
    }

    return nodes;
}

export function rootOf(node) {
    let root = node;

    while (root?.parent) {
        root = root.parent;
    }

    return root;
}

/** Whether a session is somewhere under the lead with this id. */
export function isUnder(node, lead) {
    for (let up = node?.parent; up; up = up.parent) {
        if (up.session.id === lead) {
            return true;
        }
    }

    return false;
}

/** The sessions under one whose title has `needle`. */
export function underMatches(nodes, needle) {
    const known = new Map();

    for (const node of nodes.values()) {
        const path = [];
        let at = node;

        while (at.parent && !known.has(at)) {
            path.push(at);
            at = at.parent;
        }

        let under = known.get(at) ?? false;

        for (const each of path.reverse()) {
            under ||= each.parent.session.title.toLowerCase().includes(needle);
            known.set(each, under);
        }
    }

    return new Set([...known].flatMap(([node, under]) => (under ? [node.session.id] : [])));
}

/** "Lead › Its worker": the way down to a session, the last four of it. */
export function breadcrumb(node) {
    const names = [];
    let parent = node?.parent;

    while (parent && names.length < 4) {
        names.unshift(parent.session.title);
        parent = parent.parent;
    }

    return [...(parent ? ["…"] : []), ...names].join(" › ");
}

/** What a row at the top has beside it: no lines. The same array each time. */
export const NO_BRANCHES = Object.freeze([]);

const rootFolder = (session) => session.root;

/** Whether a session shows under its parent's row when that is open. */
function isInline({ session, parent }, { shownIds, sameFolder, exclude, folderOf = rootFolder }) {
    return (
        !session.archived &&
        !exclude?.has(session.id) &&
        (!shownIds || shownIds.has(session.id)) &&
        (!sameFolder || folderOf(session) === folderOf(parent.session))
    );
}

export const hasInlineChildren = (node, options) =>
    node.children.some((child) => isInline(child, options));

const plainRow = (session, depth = 0, branches = NO_BRANCHES, crumb = "") => ({
    kind: "row",
    session,
    depth,
    branches,
    crumb,
});

/** Rows, each with the sessions under it when it is `expanded`, newest first. A branch says whether its level goes on. */
export function expandFamilies(sessions, nodes, expanded, options = {}) {
    const out = [];
    const seen = new Set(sessions.map(({ id }) => id));

    const addChildren = (parent, above) => {
        const direct = parent.children
            .filter((child) => !seen.has(child.session.id) && isInline(child, options))
            .sort(
                (a, b) => b.session.updatedAt - a.session.updatedAt || b.session.id - a.session.id,
            );

        for (const [at, child] of direct.entries()) {
            const branches = [...above, at < direct.length - 1];

            seen.add(child.session.id);
            out.push(plainRow(child.session, Math.min(branches.length, 3), branches));

            if (expanded.has(child.session.id)) {
                addChildren(child, branches);
            }
        }
    };

    for (const session of sessions) {
        out.push(plainRow(session));

        if (expanded.has(session.id) && nodes.has(session.id)) {
            addChildren(nodes.get(session.id), NO_BRANCHES);
        }
    }

    return out;
}

/** Whether a linked session shows already, under parents that are all open. */
function showsInTree(node, expanded, options) {
    if (!node?.parent || expanded.size === 0) {
        return false;
    }

    for (let at = node; at.parent; at = at.parent) {
        if (!expanded.has(at.parent.session.id) || !isInline(at, options)) {
            return false;
        }
    }

    return true;
}

/** The top rows by folder: roots, pinned sessions, and linked ones in another folder than their parent. */
export function folderRoots(shown, nodes, pinned, folderOf = rootFolder) {
    const pins = new Set(pinned);
    const shownIds = new Set(shown.map(({ id }) => id));

    return shown.filter((session) => {
        const parent = nodes.get(session.id)?.parent;

        return (
            pins.has(session.id) ||
            !parent ||
            !shownIds.has(parent.session.id) ||
            folderOf(parent.session) !== folderOf(session)
        );
    });
}

/** How many pinned or working linked sessions Recent shows as shortcuts; the rest are "+N more". */
export const SHORTCUT_LIMIT = 2;

/**
 * Recent's rows: the first pinned or working linked sessions, and the open one when it does not show yet
 * (`shortcuts`), the other pinned or working ones (`overflow`), and the roots. One that shows under an open parent is
 * in neither.
 */
export function recentRows(shown, nodes, open, expanded = new Set()) {
    const shownIds = new Set(shown.map(({ id }) => id));
    const linked = shown.filter(({ id }) => nodes.get(id)?.parent);
    const apart = linked.filter(({ id }) => !showsInTree(nodes.get(id), expanded, { shownIds }));
    const eligible = apart.filter(({ pinned, active }) => pinned || active);
    const shortcuts = eligible.slice(0, SHORTCUT_LIMIT);
    const current = apart.find(({ id }) => id === open);

    if (current && !shortcuts.includes(current)) {
        shortcuts.push(current);
    }

    return {
        shortcuts,
        overflow: eligible.filter((session) => !shortcuts.includes(session)),
        roots: shown.filter(({ id }) => !nodes.get(id)?.parent),
    };
}

/**
 * Where the "+N more" of Recent's shortcuts goes: the index of their lead when they share one, else Pinned & working;
 * filtered to Working or Pinned when all of them are. Null with none.
 */
export function shortcutsMore(overflow, nodes) {
    if (overflow.length === 0) {
        return null;
    }

    const leads = new Set(
        overflow.map((session) => rootOf(nodes.get(session.id))?.session ?? session),
    );
    const lead = leads.size === 1 ? [...leads][0] : null;

    return {
        scope: lead ? String(lead.id) : "work",
        lead,
        count: overflow.length,
        filter: overflow.every(({ active }) => active)
            ? "working"
            : overflow.every(({ pinned }) => pinned)
              ? "pinned"
              : "all",
    };
}
