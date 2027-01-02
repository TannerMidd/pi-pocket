// What the list puts where: the groups of each tab, the matches of a search, and the pages of the index. Reads the facts
// of `core:session-list` and nothing of the page.
import {
    breadcrumb,
    expandFamilies,
    familiesOf,
    folderRoots,
    isUnder,
    NO_BRANCHES,
    recentRows,
    rootOf,
    shortcutsMore,
    underMatches,
} from "./families.js";

const DAY = 86_400_000;

/** How many sessions a page of the index, or a search, shows. */
export const PAGE_SIZE = 12;

/** When today began, in this device's time zone. */
export function todayStart() {
    const today = new Date();

    today.setHours(0, 0, 0, 0);

    return today.getTime();
}

/** Which day group a time falls in: `start` is when today began (`todayStart`). */
export function dayGroup(ms, start) {
    if (ms >= start) {
        return "Today";
    }

    if (ms >= start - DAY) {
        return "Yesterday";
    }

    if (ms >= start - 6 * DAY) {
        return "This week";
    }

    return ms >= start - 29 * DAY ? "This month" : "Earlier";
}

// ─── Search ──────────────────────────────────────────────────────────────────

/** What a search looks through in each session, lowercased: made once for each version of it and of its words. */
const haystacks = new WeakMap();

/** `words`: what modules give the session for a search, lowercased. `short`: a path as the app shows it. */
export function isMatch(session, needle, words, short) {
    let kept = haystacks.get(session);

    if (kept?.words !== words) {
        kept = {
            words,
            text: `${session.id} ${session.title} ${session.cwd} ${short(session.cwd)} ${session.model ?? ""} ${words.join(" ")}`.toLowerCase(),
        };
        haystacks.set(session, kept);
    }

    return kept.text.includes(needle);
}

/**
 * What a search matched in a session other than its title, for its row to show: its folder (from the part that
 * matched), its model, or a word that a module gave it, such as a tag. Undefined when the title matched.
 */
export function hitOf(session, needle, words, short) {
    if (!needle || session.title.toLowerCase().includes(needle)) {
        return undefined;
    }

    const hit = [short(session.cwd), session.cwd, session.model].find((text) =>
        text?.toLowerCase().includes(needle),
    );

    // A path from the folder: its start is the same in every row, and would push the match out of sight.
    if (hit && hit !== session.model) {
        const parts = hit.split("/");
        const at = parts.findLastIndex((part) => part.toLowerCase().includes(needle));

        return at > 0 ? `…/${parts.slice(at).join("/")}` : hit;
    }

    return hit ?? words.find((word) => word.includes(needle));
}

/** Titles that sessions of more than one folder have: a match then says which folder it is in. */
export function repeatedTitles(sessions, archived) {
    const folders = new Map();
    const titles = new Set();

    for (const { title, untitled, cwd, archived: away } of sessions) {
        if (away !== archived || untitled) {
            continue;
        }

        if (folders.has(title) && folders.get(title) !== cwd) {
            titles.add(title);
        }

        folders.set(title, cwd);
    }

    return titles;
}

// ─── Priority ────────────────────────────────────────────────────────────────

const NEED_RANK = { ask: 0, failed: 1, agents: 2 };

/** What waits longest first, then what failed last. */
export function byNeed(a, b) {
    const rank = (session) => NEED_RANK[session.needsYou] ?? 3;

    return (
        rank(a) - rank(b) ||
        (rank(a) === 0
            ? a.waits.since - b.waits.since
            : (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt))
    );
}

/** The Priority group of a session. One whose call was answered here needs nobody, though the list has not heard. */
export function slotOf(session) {
    if (session.needsYou !== null && !session.answered) {
        return "needs";
    }

    if (session.unread) {
        return "ready";
    }

    return session.running ? "working" : "quiet";
}

/** Count sessions, not calls: a single row can hold several waits or failed subagents. */
function needsDetail(sessions) {
    let waiting = 0;
    let single = true;

    for (const { needsYou, agents, waits } of sessions) {
        if (needsYou === null || agents.failed > 0) {
            return null;
        }

        if (needsYou === "ask") {
            waiting++;
            single &&= waits.calls === 1 && !waits.card;
        }
    }

    const failed = sessions.length - waiting;

    if (waiting === 0 || failed === 0) {
        return null;
    }

    const requests = single
        ? `${waiting} request${waiting === 1 ? "" : "s"}`
        : `${waiting} waiting`;

    return `${requests} · ${failed} failure${failed === 1 ? "" : "s"}`;
}

const PRIORITY = [
    ["needs", "Needs you"],
    ["ready", "Ready to read"],
    ["working", "Working"],
    ["quiet", "Quiet"],
];

/** `held`: the open session, and the group it was in as it opened: reading it moves it nowhere until another opens. */
function priorityGroups(shown, nodes, held) {
    const slots = { needs: [], ready: [], working: [], quiet: [] };

    for (const session of shown) {
        let slot = slotOf(session);

        // A new need still comes first.
        if (
            session.id === held.id &&
            held.slot !== null &&
            slot !== held.slot &&
            slot !== "needs" &&
            !(held.slot === "needs" && held.asked)
        ) {
            slot = held.slot;
        }

        slots[slot].push(session);
    }

    slots.needs.sort(byNeed);

    return PRIORITY.filter(([slot]) => slots[slot].length > 0).map(([slot, label]) => ({
        key: `priority:${slot}`,
        slot,
        label,
        detail: slot === "needs" ? needsDetail(slots.needs) : null,
        sessions: slots[slot],
        hidden: slots[slot],
    }));
}

/** Children of one family shown in one Priority group; the rest are "+N more", in the family's index. */
const FAMILY_SHOWN = 5;
/** What the index filters to for a Priority group, where it has such a filter. */
const FAMILY_FILTER = { needs: "attention", working: "working" };

const rowItem = (session, depth = 0, branches = NO_BRANCHES, crumb = "") => ({
    kind: "row",
    session,
    depth,
    branches,
    crumb,
});

/**
 * A Priority group's rows under their families' leads, in the order of the group, a family where its first session is:
 * the lead (the group's own row when it is a member, else a muted one), then at most `FAMILY_SHOWN` of its sessions in
 * the group, then "+N more". A session with no family that shows stays a plain row.
 */
function familyItems({ sessions, slot }, nodes, shownIds) {
    // The lead of a session, where it shows in the list: a lead that nobody here can see stays out of it.
    const leadOf = (session) => {
        const node = nodes.get(session.id);
        const root = rootOf(node);

        return root && root !== node && shownIds.has(root.session.id) ? root : null;
    };

    const leads = new Set(sessions.flatMap((session) => leadOf(session)?.session.id ?? []));
    const families = new Map();
    const order = [];

    for (const session of sessions) {
        const lead = leadOf(session);
        const id = lead?.session.id ?? (leads.has(session.id) ? session.id : undefined);

        if (id === undefined) {
            order.push({ session });

            continue;
        }

        if (!families.has(id)) {
            families.set(id, { lead: lead?.session ?? session, member: false, kids: [] });
            order.push({ family: families.get(id) });
        }

        if (lead) {
            const node = nodes.get(session.id);

            families.get(id).kids.push([session, node.parent === lead ? "" : breadcrumb(node)]);
        } else {
            families.get(id).member = true;
        }
    }

    return order.flatMap(({ session, family }) => {
        if (session) {
            return [rowItem(session)];
        }

        const { lead, member, kids } = family;
        const shown = kids.slice(0, FAMILY_SHOWN);
        const overflow = kids.length - shown.length;

        return [
            member ? rowItem(lead) : { kind: "lead", session: lead },
            ...shown.map(([kid, crumb], at) =>
                rowItem(kid, 1, [at < shown.length - 1 || overflow > 0], crumb),
            ),
            ...(overflow > 0
                ? [
                      {
                          kind: "more",
                          lead,
                          count: overflow,
                          filter: FAMILY_FILTER[slot] ?? "all",
                          depth: 1,
                          branches: [false],
                      },
                  ]
                : []),
        ];
    });
}

// ─── A group's rows ──────────────────────────────────────────────────────────

/** A flood of calls would push everything else away. */
const NEEDS_SHOWN = 6;

/** Needs you's first rows, and the one open in its row: a lead, and "+N more", only with a row that shows. */
function firstNeeds(items, asking) {
    const kept = [];
    let shown = 0;
    let lead = null;
    let last = false;

    for (const item of items) {
        if (item.kind === "lead") {
            lead = item;
        } else if (item.kind === "more") {
            if (last) {
                kept.push(item);
            }
        } else {
            if (item.depth === 0) {
                lead = null;
            }

            last = shown < NEEDS_SHOWN || item.session.id === asking;

            if (last) {
                kept.push(...(lead ? [lead, item] : [item]));
                lead = null;
                shown++;
            }
        }
    }

    // The line of a family whose other children were left out ends at the last one that shows.
    return kept.map((item, at) =>
        item.depth === 1 && item.branches?.[0] === true && kept[at + 1]?.depth !== 1
            ? { ...item, branches: [false] }
            : item,
    );
}

/**
 * What a group draws: its `items` (rows, leads, the sessions under open rows, and "+N more"), the `sessions` among them,
 * and how many more Needs you holds back (all of them show once asked for: `all`). `expand`: see `expandOptions`.
 */
export function groupView(group, { nodes, shownIds, asking = null, all = false, expand = null }) {
    let items = group.slot
        ? familyItems(group, nodes, shownIds)
        : expand && group.key !== "linked-shortcuts"
          ? expandFamilies(group.sessions, nodes, expand.expanded, expand)
          : group.sessions.map((session) => rowItem(session));

    if (group.more) {
        items = [...items, { kind: "more", ...group.more, depth: 0, branches: null }];
    }

    const sessionsIn = (list) => list.flatMap((item) => (item.kind === "row" ? item.session : []));
    const total = sessionsIn(items).length;

    if (group.slot === "needs" && !all && total > NEEDS_SHOWN) {
        items = firstNeeds(items, asking);
    }

    const sessions = sessionsIn(items);

    return { items, sessions, hidden: total - sessions.length };
}

/** `items` up to the `count`th row: a lead shows only with a row after it. */
export function firstItems(items, count) {
    let rows = 0;
    let end = 0;

    for (const [at, item] of items.entries()) {
        if (item.kind === "row") {
            if (rows === count) {
                break;
            }

            rows++;
            end = at + 1;
        } else if (item.kind === "more" && end === at) {
            end = at + 1;
        }
    }

    return rows === 0 ? [] : items.slice(0, end);
}

// ─── The tabs ────────────────────────────────────────────────────────────────

/** Recent's linked shortcuts past their limit, as what a "+N more" row needs. */
function moreShortcuts(overflow, nodes) {
    const more = shortcutsMore(overflow, nodes);

    if (!more) {
        return null;
    }

    const what = { working: "working", pinned: "pinned" }[more.filter] ?? "pinned or working";
    const noun = more.count === 1 ? "linked session" : "linked sessions";
    const of = more.lead ? ` of ${more.lead.title}` : "";

    return { ...more, opener: "more-shortcuts", label: `${more.count} more ${what} ${noun}${of}` };
}

/** The pinned sessions, then the rest by day, by folder, or by workspace. */
function plainGroups(shown, { byFolder, pinned, today, workspaces }) {
    const byId = new Map(shown.map((session) => [session.id, session]));
    const first = pinned.map((id) => byId.get(id)).filter(Boolean);
    const pins = new Set(first);
    const rest = shown.filter((session) => !pins.has(session));
    const groups = first.length > 0 ? [{ key: "pinned", label: "Pinned", sessions: first }] : [];

    if (byFolder && workspaces) {
        return [
            ...groups,
            ...workspaces.map((workspace) => ({
                key: `workspace:${workspace.id}`,
                workspace,
                sessions: rest.filter((session) => session.workspace === workspace.id),
            })),
        ];
    }

    const byKey = new Map();

    for (const session of rest) {
        const day = byFolder ? undefined : dayGroup(session.updatedAt, today);
        const key = byFolder ? `dir:${session.root}` : `day:${day}`;

        if (!byKey.has(key)) {
            byKey.set(key, {
                key,
                label: day,
                path: byFolder ? session.root : undefined,
                sessions: [],
            });
        }

        byKey.get(key).sessions.push(session);
    }

    return [...groups, ...byKey.values()];
}

const newestFirst = (a, b) => b.updatedAt - a.updatedAt || a.id - b.id;
const oldestFirst = (a, b) => a.updatedAt - b.updatedAt || a.id - b.id;
const isAtWork = (session) => !session.archived && (session.pinned || session.active);

const INDEX_FILTERS = {
    all: () => true,
    archived: (session) => session.archived,
    pinned: (session) => session.pinned,
    working: (session) => session.active,
    attention: (session) => session.needsYou !== null,
};

/** Whether an index of `scope` has a session: all, pinned or at work, in need of the person, or a lead's family. */
function inScope(scope, session, nodes) {
    return (
        scope === "all" ||
        (scope === "work" && isAtWork(session)) ||
        (scope === "attention" && session.needsYou !== null) ||
        isUnder(nodes.get(session.id), Number(scope))
    );
}

/** One page of sessions, as one group with no name. */
function onePage(shown, order, page) {
    const last = Math.max(0, Math.ceil(shown.length / PAGE_SIZE) - 1);
    const at = Math.min(last, page);
    const sorted = [...shown].sort(order);
    const sessions = sorted.slice(at * PAGE_SIZE, (at + 1) * PAGE_SIZE);
    const group = { key: "flat", label: "Sessions shown", sessions, hidden: sessions };

    return { shown: sorted, groups: [group], at, last };
}

/** An index's sessions, a page at a time. `keeps`: what the filters that are on keep, or null. */
export function indexList(sessions, { scope, filter, sort, page, needle, keeps, matches }) {
    const nodes = familiesOf(sessions);
    const under = needle ? underMatches(nodes, needle) : null;
    const shown = sessions.filter(
        (session) =>
            session.archived === (filter === "archived") &&
            (!keeps || keeps(session.id)) &&
            inScope(scope, session, nodes) &&
            INDEX_FILTERS[filter]?.(session) &&
            (!needle || under.has(session.id) || matches(session, needle)),
    );

    return onePage(shown, { priority: byNeed, old: oldestFirst }[sort] ?? newestFirst, page);
}

/** What a search finds: the first of them, newest first. */
export function searchList(sessions, { archived, needle, keeps, matches }) {
    const under = underMatches(familiesOf(sessions), needle);
    const shown = sessions.filter(
        (session) =>
            session.archived === archived &&
            (!keeps || keeps(session.id)) &&
            (under.has(session.id) || matches(session, needle)),
    );

    return onePage(shown, newestFirst, 0);
}

/** The groups of a tab. `held`: see `priorityGroups`. `workspaces`: a group each, in place of the folders. */
export function tabList(
    sessions,
    { tab, keeps, pinned, today, open, expanded, held, workspaces = null, folderOf },
) {
    const nodes = familiesOf(sessions);
    const shown = sessions.filter(
        (session) => session.archived === (tab === "archived") && (!keeps || keeps(session.id)),
    );
    const whole = (group) => ({ hidden: group.sessions, ...group });

    if (tab === "priority") {
        return { shown, groups: priorityGroups(shown, nodes, held) };
    }

    const counts = {
        work: shown.filter(isAtWork).length,
        needs: shown.filter(({ needsYou }) => needsYou !== null).length,
    };

    if (tab === "archived") {
        return {
            shown,
            groups: [whole({ key: "flat", label: "Archived", sessions: shown })],
            ...counts,
        };
    }

    if (tab === "folders") {
        const top = folderRoots(shown, nodes, pinned, folderOf);

        return {
            shown,
            groups: plainGroups(top, { byFolder: true, pinned, today, workspaces }).map(whole),
            ...counts,
        };
    }

    const { shortcuts, overflow, roots } = recentRows(shown, nodes, open, expanded);
    const groups = plainGroups(roots, { byFolder: false, pinned, today }).map(whole);

    if (shortcuts.length > 0) {
        groups.unshift({
            key: "linked-shortcuts",
            label: "Linked shortcuts",
            sessions: shortcuts,
            // The ones past the limit count, and mark a folded group, too.
            hidden: [...shortcuts, ...overflow],
            more: moreShortcuts(overflow, nodes),
        });
    }

    return { shown, groups, ...counts };
}
