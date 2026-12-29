// The sidebar: the rail (Pi, the tools, and you; folded, numbered sessions too) and the session list beside it, in the
// sidebar, the drawer, and a phone's home screen; and the order and archiving of sessions.
import { Component } from "preact";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { isNetworkError, NETWORK_ERROR_MESSAGE } from "./api-client.js";
import { useTouchHoldToTalk } from "./assistant-hold.js";
import { assistantEnabled, openAssistant } from "./assistant-mode.js";
import { Avatar, folderColor, initials } from "./avatar.js";
import { goBack, goHome, routeUnder, useBack } from "./back.js";
import {
    sessionActions,
    sessionChips,
    sessionFilters,
    sessionFilterTest,
    sessionInfo,
    sessionWords,
} from "./extension-ui.js";
import { useDragToClose } from "./gestures.js";
import { keyHint } from "./keys.js";
import { wholeOnTile } from "./peeks.js";
import { pipUnread } from "./pip.js";
import { drawPin, isPin, PinGroup, PinStrip, resolvedRailPins } from "./rail-pins.js";
import { DraftLabel } from "./session-draft.js";
import {
    ancestorMatches,
    atWork,
    belongsTo,
    breadcrumb,
    descendantCount,
    expandFamilyRows,
    familyAttention,
    familyIndex,
    folderRoots,
    hasInlineChildren,
    NO_BRANCHES,
    recentRows,
    shortcutsMore,
} from "./session-tree.js";
import { nameOf } from "./sheets/paths.js";
import { defineItem, slotItems } from "./slots.js";
import {
    actions,
    attempt,
    canSteer,
    chatReadStored,
    closeSheet,
    collab,
    navigate,
    notify,
    isUnread,
    openSheet,
    scoped,
    sessionUnread,
    setChatReadAt,
    setUnread,
    stillMoving,
    store,
    workspaceOrder,
    openFamily,
    openId as markedOpen,
    toggleNavigation,
    viewSynced,
    worktreeReleasedOf,
} from "./store.js";
import { dismiss as dismissSubagent } from "./subagents.js";
import { openApproval } from "./transcript-approvals.js";
import { finishedUnseen, fromServer, markSeen, restoreSeen, seenSnapshot } from "./seen.js";
import {
    isPinned,
    isRailPinned,
    motionLevel,
    prefs,
    setPrefs,
    toggleList,
    togglePin,
} from "./theme.js";
import { renderView } from "./views.js";
import { LIST_OVER, TOUCH_WIDE, WIDE } from "./wide.js";
import { Drawn, drawn } from "./workspace-parts.js";
import {
    APPLE,
    dragWidth,
    drawnFor,
    formatWhen,
    html,
    Icon,
    memo,
    railState,
    scrimPress,
    shortPath,
    Slide,
    timeAgo,
    useMinute,
    usePresence,
    useScrollMore,
    useSide,
    useSlide,
} from "./ui.js";
import {
    currentWorkspace,
    listWorkspaces,
    NeedsElsewhere,
    showWorkspace,
    folderOf as sourceFolder,
    startInWorkspace,
    WorkspaceMark,
    workspaceOf,
    workspacesOn,
    WorkspaceTitle,
} from "./workspaces.js";

/**
 * Back to the session list, where it is not beside the conversation: back past the sessions opened from it, as a
 * phone's back would go, or to it in this session's place when history does not lead there.
 */
export const toSessions = () => goHome(() => navigate(null, { replace: true }));

/** Warn about stale rows without redrawing the list on each reconnect. */
function SessionCount({ count, firstSession }) {
    const [connection, setConnection] = useState(store.state.connection);

    useLayoutEffect(() => store.subscribe((state) => setConnection(state.connection)), []);

    if (count !== undefined && connection !== "open") {
        return html`<span
            class="sessions-count offline"
            role="status"
            title="Showing the last known session states"
        >${connection === "closed" ? "Offline" : "Connecting…"}</span>`;
    }

    return firstSession ? null : html`<span class="sessions-count">${count}</span>`;
}

/** The session list on its way: rows shaped like sessions, lit in turn. */
function LoadingSessions() {
    return html`<div role="status" aria-label="Loading sessions">
        ${[72, 54, 64, 46, 58].map(
            (width, index) =>
                html`<div
                    class="session-placeholder"
                    aria-hidden="true"
                    style=${`--width: ${width}%; --delay: ${index * 0.12}s`}
                >
                    <span></span>
                </div>`,
        )}
    </div>`;
}

const truncate = (text, length) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

const offerUndo = (level, message, action) => notify(level, message, action, "Undo");
const actionWord = () => (matchMedia("(pointer: coarse)").matches ? "Tap" : "Click");

/**
 * Archive sessions, or bring them back, then say so in a notice that undoes it. Archiving the open session leaves it
 * for the home screen; undoing that opens it again.
 */
export async function setArchived(ids, archived, { undo = true } = {}) {
    if (ids.length === 0) {
        return;
    }

    const titles = new Map(
        store.state.sessions.map((session) => [session.id, session.title ?? "New session"]),
    );
    // Archiving does not stop a run or a call that waits.
    const busy = new Set(
        store.state.sessions
            .filter((session) => session.busy || session.waiting)
            .map((session) => session.id),
    );

    markMoving(ids, archived);
    const results = await Promise.allSettled(
        ids.map((id) => actions.updateSession(id, { archived })),
    );
    const done = ids.filter((_, index) => results[index].status === "fulfilled");

    // Rows that failed come back at once; the rest stay dimmed until the server's list shows them moved.
    unmarkMoving(
        ids.filter((id) => !done.includes(id)),
        archived,
    );
    const failures = results.filter((result) => result.status === "rejected");

    if (failures.length > 0) {
        const reason = failures[0].reason;
        const verb = `${archived ? "archive" : "unarchive"}${failures.length > 1 ? ` ${failures.length} sessions` : ""}`;

        notify(
            "error",
            `Could not ${verb}: ${isNetworkError(reason) ? NETWORK_ERROR_MESSAGE : (reason?.message ?? String(reason))}`,
        );
    }

    const open = store.state.conversationId;
    const left = undo && archived && done.includes(open);

    if (left) {
        navigate(null);
    }

    if (!undo || done.length === 0) {
        return;
    }

    const what =
        done.length === 1
            ? `“${truncate(titles.get(done[0]) ?? "", 48)}”`
            : `${done.length} sessions`;

    const going = archived ? done.filter((id) => busy.has(id)).length : 0;
    const still =
        going === 0
            ? ""
            : done.length === 1
              ? " It still works or waits for you."
              : ` ${going} of them still ${going === 1 ? "works or waits" : "work or wait"} for you.`;

    offerUndo(
        going > 0 ? "warning" : "info",
        `${archived ? "Archived" : "Unarchived"} ${what}.${still}`,
        async () => {
            await setArchived(done, !archived, { undo: false });

            if (left && store.state.conversationId === null) {
                navigate(open);
            }
        },
    );

    // Archiving leaves repeating schedules running, with their reports in a session nobody looks at: say so, in one
    // notice for them all, so a bulk archive does not push the undo out of the notices.
    const kept = archived
        ? done
              .map((id) => ({ id, repeating: results[ids.indexOf(id)].value?.repeating ?? 0 }))
              .filter((each) => each.repeating > 0)
        : [];
    const total = kept.reduce((sum, each) => sum + each.repeating, 0);

    if (kept.length > 0) {
        const first = `“${truncate(titles.get(kept[0].id) ?? "", 48)}”`;
        const schedules = `${total} repeating schedule${total === 1 ? "" : "s"}`;

        notify(
            "info",
            kept.length === 1
                ? `${first} keeps ${schedules} running. ${actionWord()} to see ${total === 1 ? "it" : "them"}.`
                : `${kept.length} archived sessions keep ${schedules} running. ${actionWord()} to see those of ${first}.`,
            () => navigate(kept[0].id, { sheet: { type: "schedules" } }),
        );
    }
}

/**
 * Mark sessions as on their way into the archive (true) or out of it (false). The store drops a mark once the list
 * shows the session where it was going; should that never happen (someone moved it straight back, or the request
 * hangs), the mark goes after a while anyway.
 */
function markMoving(ids, archived) {
    store.set((state) => ({
        moving: stillMoving(
            { ...state.moving, ...Object.fromEntries(ids.map((id) => [id, archived])) },
            state.sessions,
        ),
    }));
    setTimeout(() => unmarkMoving(ids, archived), 10_000);
}

/** Drop the marks, but not ones made since the other way (an undo, say). */
function unmarkMoving(ids, archived) {
    if (!ids.some((id) => store.state.moving[id] === archived)) {
        return;
    }

    store.set((state) => {
        const moving = { ...state.moving };

        for (const id of ids) {
            if (moving[id] === archived) {
                delete moving[id];
            }
        }

        return { moving };
    });
}

const CLOSED_KEY = "pocket.closedGroups";

const readClosed = () => {
    try {
        return new Set(JSON.parse(localStorage.getItem(CLOSED_KEY) ?? "[]"));
    } catch {
        return new Set();
    }
};

const PAGE_SIZE = 12;
const DAY = 86_400_000;

/** When today began, in this device's time zone: worked out once for each grouping, not once for each session. */
function todayStart() {
    const today = new Date();

    today.setHours(0, 0, 0, 0);

    return today.getTime();
}

/** Which day bucket a time falls in, in this device's time zone: `start` is when today began (`todayStart`). */
function dayGroup(ms, start) {
    if (ms >= start) {
        return "Today";
    }

    if (ms >= start - DAY) {
        return "Yesterday";
    }

    if (ms >= start - 6 * DAY) {
        return "This week";
    }

    if (ms >= start - 29 * DAY) {
        return "This month";
    }

    return "Earlier";
}

/** `~/Development/pi-pocket` with its last part bold, for a folder group's name. */
function FolderName({ path }) {
    const at = path.lastIndexOf("/");

    if (at <= 0) {
        return html`<b class="last">${path}</b>`;
    }

    // A long path gives way before its last part does.
    return html`<span class="first">${path.slice(0, at + 1)}</span>
        <b class="last">${path.slice(at + 1)}</b>`;
}

/**
 * What a search matched, marked by the browser (the CSS Custom Highlight API, `::highlight(session-search)`) rather than
 * drawn in the rows: a key then draws again only the rows that come and go, not each row it keeps. Null in a browser
 * without it: there the rows draw the mark themselves (`withMark`).
 */
const searchMarks =
    typeof Highlight === "function" && globalThis.CSS?.highlights ? new Highlight() : null;

if (searchMarks) {
    CSS.highlights.set("session-search", searchMarks);
}

/** Its children as they were while `hidden` stays true: what a search hides of the list is not drawn again meanwhile. */
class Kept extends Component {
    shouldComponentUpdate(next) {
        return !(this.props.hidden && next.hidden);
    }

    render({ children }) {
        return children;
    }
}

/** Mark `needle` in the titles and hits of the rows that show in `box`, in place of `ranges`, the list's marks before. */
function markMatches(box, needle, ranges) {
    for (const range of ranges.splice(0)) {
        searchMarks.delete(range);
    }

    if (!needle || !box) {
        return;
    }

    for (const words of box.querySelectorAll(
        "section:not(.kept) :is(.session-title:not(.with-hit), .session-name, .session-hit)",
    )) {
        const first = words.firstChild;
        const text = first?.classList?.contains("session-draft") ? first.nextSibling : first;
        const at = text?.nodeType === Node.TEXT_NODE ? text.data.toLowerCase().indexOf(needle) : -1;

        // Static: a live range is kept up to date by every change to the page, hundreds of rows going included.
        if (at !== -1) {
            const range = new StaticRange({
                startContainer: text,
                startOffset: at,
                endContainer: text,
                endOffset: Math.min(text.length, at + needle.length),
            });

            searchMarks.add(range);
            ranges.push(range);
        }
    }
}

/** The text with what matched the search marked, where the browser cannot mark it (`searchMarks`). */
function withMark(text, needle) {
    const at = needle ? text.toLowerCase().indexOf(needle) : -1;

    if (at === -1) {
        return text;
    }

    const end = at + needle.length;

    return html`${text.slice(0, at)}<mark>${text.slice(at, end)}</mark>${text.slice(end)}`;
}

/** What a search looks through in each session, lowercased: made once for each version of it and of its words. */
const haystacks = new WeakMap();

function haystackOf(session, home) {
    const words = sessionWords(session);
    let kept = haystacks.get(session);

    if (kept?.words !== words || kept.home !== home) {
        kept = {
            words,
            home,
            text: `${session.id} ${session.title ?? "New session"} ${session.cwd} ${shortPath(session.cwd, home)} ${session.model ?? ""} ${words.join(" ")}`.toLowerCase(),
        };
        haystacks.set(session, kept);
    }

    return kept.text;
}

/**
 * What a search matched in a session other than its title, for its row to show: its folder (from the part that
 * matched), its model, or a word an extension gave it, such as a tag. Undefined when the title matched.
 */
function hitOf(session, needle, home) {
    if (!needle || (session.title ?? "New session").toLowerCase().includes(needle)) {
        return undefined;
    }

    const path = shortPath(session.cwd, home);
    const hit = [path, session.cwd, session.model].find((text) =>
        text?.toLowerCase().includes(needle),
    );

    // A path from the folder: its start is the same in every row, and would push the match out of sight.
    if (hit && hit !== session.model) {
        const parts = hit.split("/");
        const at = parts.findLastIndex((part) => part.toLowerCase().includes(needle));

        return at > 0 ? `…/${parts.slice(at).join("/")}` : hit;
    }

    return hit ?? sessionWords(session).find((word) => word.includes(needle));
}

/** Failed subagents nobody has dealt with (seen or dismissed), of a session's counts or the rail's totals. */
const failing = (counts) => (counts.failed ?? 0) - (counts.dealt ?? 0);

const failedRun = (session, state = store.state) =>
    session.failed === true && (isUnread(session.id) || finishedUnseen(session, state));

export function needOf(session, state = store.state) {
    if (session.waiting) {
        return "ask";
    }

    if (failedRun(session, state)) {
        return "failed";
    }

    return failing(session.subagents ?? {}) > 0 ? "agents" : null;
}

function needsYouCount(sessions = store.state.sessions, state = store.state) {
    return sessions.reduce(
        (sum, session) => sum + (!session.archived && needOf(session, state) ? 1 : 0),
        0,
    );
}

/**
 * The sessions whose linked sessions, at any depth, are at work: one that started them waits for their reports, so it
 * is at work too, though nothing runs in it until they answer.
 */
function linkedAtWork(sessions) {
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const team = new Set();

    for (const session of sessions) {
        if (session.archived || !atWork(session)) {
            continue;
        }

        let parent = session.linkedFrom?.id;

        while (parent !== undefined && !team.has(parent)) {
            team.add(parent);
            parent = byId.get(parent)?.linkedFrom?.id;
        }
    }

    return team;
}

function slotOf(session, { state, collabs, answered, team }) {
    const need = needOf(session, state);
    const ask = session.approval;
    // A call answered from here is no longer yours while the list has not heard yet, unless more wait behind it.
    const answeredNow =
        need === "ask" && ask !== undefined && answered.has(ask.id) && ask.count <= 1;

    if (need !== null && !answeredNow) {
        return "needs";
    }

    if (
        isUnread(session.id) ||
        finishedUnseen(session, state) ||
        (collabs && session.id !== markedOpen(state) && sessionUnread(session, state))
    ) {
        return "ready";
    }

    return atWork(session) || team?.has(session.id) ? "working" : "quiet";
}

const NEED_RANK = { ask: 0, failed: 1, agents: 2 };

function needOrder(state) {
    const rank = (session) => NEED_RANK[needOf(session, state)] ?? 3;

    return (a, b) =>
        rank(a) - rank(b) ||
        (rank(a) === 0
            ? (a.approval?.at ?? 0) - (b.approval?.at ?? 0)
            : (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt));
}

/** Count sessions, not calls: a single row can hold several waits or failed subagents. */
function priorityDetail(sessions, state) {
    let waiting = 0;
    let single = true;

    for (const session of sessions) {
        const need = needOf(session, state);

        if (!need || failing(session.subagents ?? {})) {
            return null;
        }

        if (need === "ask") {
            waiting++;
            single &&= session.approval?.count === 1 && !session.card;
        }
    }

    const failed = sessions.length - waiting;

    if (!waiting || !failed) {
        return null;
    }

    const requests = single
        ? `${waiting} request${waiting === 1 ? "" : "s"}`
        : `${waiting} waiting`;

    return `${requests} · ${failed} failure${failed === 1 ? "" : "s"}`;
}

function priorityGroups(shown, ctx, held, tree) {
    const slots = { needs: [], ready: [], working: [], quiet: [] };

    for (const session of shown) {
        let slot = slotOf(session, ctx);

        // Reading the open session moves it nowhere until another opens; a new need still comes first.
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

    slots.needs.sort(needOrder(ctx.state));
    const shownIds = new Set(shown.map((session) => session.id));
    // A session of a family whose lead shows in the list (a lead nobody here can see stays out of it): its lead, and its
    // path when it is deeper than the lead's own children.
    const rowsOf = (list) =>
        list.map((session) => {
            const node = tree.nodes.get(session.id);
            let root = node;

            while (root?.parent) {
                root = root.parent;
            }

            return root && root !== node && shownIds.has(root.session.id)
                ? {
                      session,
                      lead: root.session,
                      crumb: node.parent === root ? "" : breadcrumb(node),
                  }
                : { session };
        });
    const groups = [];

    for (const [slot, label] of [
        ["needs", "Needs you"],
        ["ready", "Ready to read"],
        ["working", "Working"],
        ["quiet", "Quiet"],
    ]) {
        if (slots[slot].length > 0) {
            const rows = rowsOf(slots[slot]);

            groups.push({
                key: `priority:${slot}`,
                slot,
                label,
                detail: slot === "needs" ? priorityDetail(slots.needs, ctx.state) : null,
                total: rows.length,
                rows,
                hidden: rows,
            });
        }
    }

    return {
        groups,
        slots: new Map(
            groups.flatMap((group) => group.rows.map((row) => [row.session.id, group.slot])),
        ),
    };
}

/** Children of one family shown in one Priority group; the rest are "+N more", in the family's index. */
const FAMILY_SHOWN = 5;

/** What the index filters to for a Priority group, where it has such a filter. */
const FAMILY_FILTER = { needs: "attention", working: "working" };

/**
 * A Priority group's rows under their families' leads, in the order of the group, a family where its first session
 * is: the lead (the group's own row when it is a member, else a muted one), then at most `FAMILY_SHOWN` of its sessions
 * in the group, then "+N more". A session with no family that shows stays a plain row.
 */
function familyItems(rows, slot) {
    const leads = new Set(rows.flatMap((row) => (row.lead ? [row.lead.id] : [])));
    const families = new Map();
    const order = [];

    for (const row of rows) {
        const id = row.lead?.id ?? (leads.has(row.session.id) ? row.session.id : undefined);

        if (id === undefined) {
            order.push({ row });

            continue;
        }

        let family = families.get(id);

        if (!family) {
            family = { lead: row.lead ?? row.session, head: null, kids: [] };
            families.set(id, family);
            order.push({ family });
        }

        if (row.lead) {
            family.kids.push(row);
        } else {
            family.head = row;
        }
    }

    return order.flatMap(({ row, family }) => {
        if (row) {
            return [{ kind: "row", row, depth: 0, branches: NO_BRANCHES, crumb: "" }];
        }

        const shown = family.kids.slice(0, FAMILY_SHOWN);
        const overflow = family.kids.length - shown.length;

        return [
            family.head
                ? { kind: "row", row: family.head, depth: 0, branches: NO_BRANCHES, crumb: "" }
                : { kind: "lead", session: family.lead },
            ...shown.map((kid, index) => ({
                kind: "row",
                row: kid,
                depth: 1,
                branches: [index < shown.length - 1 || overflow > 0],
                crumb: kid.crumb,
            })),
            ...(overflow > 0
                ? [
                      {
                          kind: "more",
                          lead: family.lead,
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

/** `items` of `familyItems` up to the `count`th row: a lead shows only with a row after it. */
function firstItems(items, count) {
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

/** Groups that start folded: the person's first unfolding is kept as `!key` in the same stored set as the folds. */
const FOLDED_AT_FIRST = new Set(["priority:quiet"]);

/** How long the focus waits for the next call's Review to draw after an answer, before the list takes it. */
const FOCUS_WAIT_MS = 1000;

/** A flood of calls would push everything else away. */
const NEEDS_SHOWN = 6;

/**
 * What a group draws: its `items` (rows, with the leads, expanded linked subtrees, and "+N more"), the `rows` among
 * them, and how many rows more a cap holds back (Needs you's six, but the one open in its row and all of them once
 * asked for).
 */
function groupView(group, asking, all, expand = null) {
    let items;

    if (group.slot) {
        items = familyItems(group.rows, group.slot);
    } else if (expand && expand.canExpand(group)) {
        items = expandFamilyRows(group.rows, expand.tree, expand.expanded, expand);
    } else {
        items = group.rows.map((row) => ({
            kind: "row",
            row,
            depth: 0,
            branches: NO_BRANCHES,
            crumb: "",
        }));
    }

    if (group.more) {
        items = [...items, { kind: "more", ...group.more, depth: 0, branches: null }];
    }

    const total = items.filter((item) => item.kind === "row").length;
    const whole = () => ({
        items,
        rows: items.flatMap((item) => (item.kind === "row" ? [item.row] : [])),
        hidden: 0,
    });

    if (group.slot !== "needs" || all || total <= NEEDS_SHOWN) {
        return whole();
    }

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

            last = shown < NEEDS_SHOWN || item.row.session.id === asking;

            if (last) {
                if (lead) {
                    kept.push(lead);
                    lead = null;
                }

                kept.push(item);
                shown++;
            }
        }
    }

    // Close the final vertical connector on any family whose remaining children were capped out of Needs you.
    for (let i = 0; i < kept.length; i++) {
        const item = kept[i];
        const next = kept[i + 1];

        if (item.depth === 1 && item.branches?.[0] === true && next?.depth !== 1) {
            kept[i] = { ...item, branches: [false] };
        }
    }

    return {
        items: kept,
        rows: kept.flatMap((item) => (item.kind === "row" ? [item.row] : [])),
        hidden: total - shown,
    };
}

export async function dismissFailures(list) {
    const runs = list.filter((session) => failedRun(session));
    const ids = runs.map((session) => session.id);
    const seen = seenSnapshot(ids);
    const marked = ids.filter((id) => isUnread(id));
    const agents = canSteer() ? list.flatMap((session) => session.failedAgents ?? []) : [];

    markSeen(...ids);

    const set = seenSnapshot(ids);

    for (const id of marked) {
        setUnread(id, false);
    }

    const results = await Promise.allSettled(
        agents.map((agent) =>
            dismissSubagent({ conversationId: agent.conversationId, answeredAt: agent.at }),
        ),
    );
    const refused = results.find((result) => result.status === "rejected");

    if (refused) {
        notify("error", refused.reason?.message ?? String(refused.reason));
    }

    const what =
        list.length === 1
            ? `“${truncate(list[0].title ?? "New session", 48)}”`
            : `${list.length} failed`;

    // A subagent's failure that was dealt with stays dealt with: there is no way back, so no undo.
    if (agents.length > 0 || ids.length === 0) {
        notify("info", `Dismissed ${what}.`);

        return;
    }

    offerUndo("info", `Dismissed ${what}.`, () => {
        const back = restoreSeen(seen, set);

        for (const id of marked.filter((each) => back.has(each))) {
            setUnread(id, true);
        }
    });
}

/** Mark sessions read: a mark, a finished run not seen yet, and new chat. Undo puts back what it changed. */
export function markRead(list, { say = true } = {}) {
    const ids = list.map((session) => session.id);
    const seen = seenSnapshot(ids);
    const marked = ids.filter((id) => isUnread(id));
    const chats = list
        .filter((session) => session.chatAt !== undefined && sessionUnread(session))
        .map((session) => [session.id, store.state.chatReads[session.id] ?? 0, session.chatAt]);

    markSeen(...ids);

    const set = seenSnapshot(ids);

    for (const id of marked) {
        setUnread(id, false);
    }

    for (const [id, , read] of chats) {
        setChatReadAt(id, read);
    }

    if (!say) {
        return;
    }

    // Undo puts back only what is still as this made it: a session read since, here or in another tab, stays read.
    offerUndo("info", `Marked ${list.length} read.`, () => {
        const back = restoreSeen(seen, set);

        for (const id of marked.filter((each) => back.has(each) && !isUnread(each))) {
            setUnread(id, true);
        }

        for (const [id, before, read] of chats) {
            if (chatReadStored(id) === read) {
                setChatReadAt(id, before);
            }
        }
    });
}

/** "2 working · 1 failed subagents": a session's subagents, for the ⑂ mark's tooltip. */
function subagentsTip(counts) {
    const shown = { ...counts, failed: failing(counts) };
    const kinds = ["working", "waiting", "failed"].filter((kind) => shown[kind] > 0);
    const total = kinds.reduce((sum, kind) => sum + shown[kind], 0);

    return `${kinds.map((kind) => `${shown[kind]} ${kind}`).join(" · ")} subagent${total === 1 ? "" : "s"}`;
}

/**
 * How long a finger rests on a row before its actions open; how far it may stray meanwhile (as far as a scroll, or the
 * drawer's drag); and how long before the row shows the press, so a scroll's start does not light it.
 */
const PRESS_MS = 450;
const PRESS_SLOP = 8;
const PRESS_SHOWS_MS = 100;

let pressedIn = null;

/**
 * Select a session in the list where its row was held, and let taps there select more (or let go), as Ctrl/⌘+click
 * does with a mouse. From the sheet a long press opens.
 */
export function selectFromList(id) {
    pressedIn?.current?.select(id);
}

export function selectedInList() {
    return pressedIn?.current?.count() ?? 0;
}

export function deselectInList() {
    pressedIn?.current?.clear();
}

/**
 * The square at the start of a session's row: its folder's color, in the shape of where the session is. The first that
 * holds wins: a call waiting for you, a request waiting for its provider's limit to clear, Pi or its subagents at work, a failed run (solid while new, drawn once seen),
 * finished since this browser last looked or marked unread (solid), and read or never run (hollow).
 */
function stateMark(session, working, marked, unseen = finishedUnseen(session), team = false) {
    const fresh = marked || unseen;

    if (session.waiting) {
        return { shape: "waiting", label: "Waiting for approval" };
    }

    if (session.limited !== undefined) {
        return { shape: "limited", label: "Waiting to retry" };
    }

    if (session.busy || working) {
        return { shape: "working", label: "Working" };
    }

    if (team) {
        return { shape: "working", label: "Its linked sessions are working" };
    }

    if (session.failed) {
        return fresh
            ? { shape: "failed", label: "Failed, not read" }
            : { shape: "failed seen", label: "Failed" };
    }

    return fresh ? { shape: "fresh", label: "Not read" } : { shape: "seen", label: "" };
}

/** A row's state for themes (`data-state`), by its square's shape: a documented name that stays when the squares change. */
const ROW_STATES = {
    waiting: "waiting",
    limited: "limited",
    working: "working",
    failed: "failed",
    fresh: "done",
    seen: "idle",
};

/**
 * Sessions whose rows this page has drawn. A row rises in only the first time: back to the list on a phone builds the
 * list anew, and every row rising in again made it flicker. A session new to the page (started since) still rises in.
 */
const shownRows = new Set();

/**
 * Rows past this place show at once. They are out of sight as the list first draws, and each row that rose in was styled
 * again at every frame of its animation: hundreds of them, in a long list.
 */
const RISING_ROWS = 30;

/** A session's square, as its row in the list draws it (the home screen's Jump back in too). */
export function sessionMark(session) {
    const counts = session.subagents ?? {};

    return stateMark(
        session,
        (counts.working ?? 0) + (counts.waiting ?? 0) > 0,
        isUnread(session.id),
        undefined,
        teamOf(store.state.sessions).has(session.id),
    );
}

/** `linkedAtWork` of the list, worked out again only when the list changes. */
let teamFor = { sessions: null, team: new Set() };

function teamOf(sessions) {
    if (teamFor.sessions !== sessions) {
        teamFor = { sessions, team: linkedAtWork(sessions) };
    }

    return teamFor.team;
}

/** Open a session's actions, as a finger held on its row does. `selection` is the list that its Select goes on in. */
export function openRowMenu(id, selection = null) {
    const session = store.state.sessions.find((each) => each.id === id);

    if (session && (!session.archived || canSteer())) {
        pressedIn = selection;
        store.set({ sheet: { type: "session", id } });
    }
}

/** What `viewSessions` gave last, and what it was made from. */
let viewed = { from: [], list: Object.freeze([]), byId: new Map() };

/**
 * The sessions as a person's own views get them (`views.js`), newest first: `SessionInfo` with the state that the app
 * works out for its own rows. Frozen, and a session that did not change is the same object as before.
 */
export function viewSessions() {
    const { state } = store;
    const { sessions, pinned, unread, peekSeen, chatRead, chatReads, server, me } = state;
    const from = [
        sessions,
        pinned,
        unread,
        peekSeen,
        chatRead,
        chatReads,
        server,
        me,
        markedOpen(),
    ];

    if (from.every((value, at) => Object.is(value, viewed.from[at]))) {
        return viewed.list;
    }

    const team = teamOf(sessions);
    const pins = new Set(pinned);
    const collabs = collab();
    const byId = new Map();

    for (const session of sessions) {
        const next = {
            ...sessionInfo(session),
            state: ROW_STATES[sessionMark(session).shape.split(" ")[0]],
            running: atWork(session) || team.has(session.id),
            needsYou: session.archived ? null : needOf(session),
            unread:
                isUnread(session.id) ||
                finishedUnseen(session) ||
                (collabs && session.id !== markedOpen() && sessionUnread(session)),
            pinned: pins.has(session.id),
            parentId: session.linkedFrom?.id ?? null,
        };
        const before = viewed.byId.get(session.id);

        byId.set(session.id, before && sameValues(before, next) ? before : Object.freeze(next));
    }

    viewed = {
        from,
        byId,
        list: Object.freeze(
            [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt || b.id - a.id),
        ),
    };

    return viewed.list;
}

/** Chain-link icon for linked sessions so they stay distinct from subagents' fork icon. */
const LINK_ICON =
    "m9.7 14.3 4.6-4.6 M9.2 10.1l-2.1 2.1a3.8 3.8 0 0 0 5.4 5.4l2.1-2.1 M14.8 13.9l2.1-2.1a3.8 3.8 0 0 0-5.4-5.4L9.4 8.5";

/** Decorative tree connector lines (`│`, `├`, `└`) for linked rows and "+N more" rows. */
function SessionBranches({ branches }) {
    if (!branches || branches.length === 0) {
        return null;
    }

    const visible = branches.slice(-3);

    return html`<span class="session-branches" data-part="session-branches" aria-hidden="true">
        ${visible.map(
            (continues, index) => html`<span
                class=${`${continues ? "continues" : ""} ${index === visible.length - 1 ? "elbow" : ""}`}
            ></span>`,
        )}
    </span>`;
}

/** A parent's count on its row's one line: link icon, count, optional attention dot, and chevron when inline-expandable. */
function familyCount(kids, trouble, chevron = false) {
    return html`
        <${Icon} path=${LINK_ICON} size=${11} />
        <span class="fold-count">${kids.toLocaleString()}</span>
        ${trouble > 0 && html`<span class="fold-alert"></span>`}
        ${chevron && html`<${Icon} name="down" size=${10} class="fold-chevron" />`}
    `;
}

/**
 * The parent's linked-session button: expands/collapses its children inline when `onToggle` is supplied,
 * or opens the Family Explorer (Priority leads, archived-only links, or cross-folder families).
 */
function familyButton(id, kids, trouble, { expanded = false, onToggle = null } = {}) {
    if (onToggle && kids > 0) {
        const verb = expanded ? "Collapse" : "Expand";
        const noun = kids === 1 ? "linked session" : "linked sessions";
        const label = `${verb} ${kids} ${noun}${trouble ? `, ${trouble} need attention` : ""}`;

        return html`<button
            class=${`session-fold ${expanded ? "expanded" : "folded"}`}
            data-part="session-fold"
            data-family-toggle=${id}
            aria-expanded=${expanded}
            aria-label=${label}
            title=${`${kids.toLocaleString()} linked${trouble ? `, ${trouble} need attention` : ""}`}
            onClick=${(event) => onToggle(id, event.currentTarget)}
        >
            <span class="family-browse-label">${familyCount(kids, trouble, true)}</span>
        </button>`;
    }

    const label =
        kids === 0
            ? "Browse archived links"
            : `Browse ${kids} linked sessions${trouble ? `, ${trouble} need attention` : ""}`;

    return html`<button
        class="session-fold"
        data-part="session-fold"
        data-family-open=${"row-" + id}
        aria-label=${label}
        title=${kids === 0 ? "Archived links only" : `${kids.toLocaleString()} linked${trouble ? `, ${trouble} need attention` : ""}`}
        onClick=${(event) => openFamily(id, "", event.currentTarget, kids === 0 ? "archived" : "all")}
    >
        <span class="family-browse-label">${familyCount(kids, trouble, false)}</span>
    </button>`;
}

/** A row's inline style: where it rises in, its indent under a lead, and how wide its count is (for what sits beside it). */
/** No extension buttons on a row: the same array each time, so a memoized row does not draw again for it. */
const NO_ACTIONS = Object.freeze([]);
/** The most extension buttons a row shows (`pocket.sessionAction` with `row`): the rest stay in its menu. */
const ROW_ACTIONS_MAX = 2;

function rowStyle(arrival, depth, kids, trouble, chevron = false) {
    const style = [
        arrival === null ? "" : `--i:${arrival}`,
        depth > 0 ? `--linked-depth:${depth}` : "",
        kids === null
            ? ""
            : `--fold-w:${Math.ceil(25 + 6.6 * kids.toLocaleString().length + (trouble > 0 ? 9 : 0) + (chevron ? 13 : 0))}px`,
    ].filter(Boolean);

    return style.length > 0 ? style.join(";") : undefined;
}

/**
 * The lead of a family in Priority, where the group holds only some of its sessions: a muted row that opens it, with
 * its count. It is not a session of the group, so it has no `data-id`, no selection, and no number.
 */
const LeadRow = memo(function LeadRow({ session, kids, trouble, onLead }) {
    const title = session.title ?? "New session";

    return html`<div
        class="session-row lead-row with-fold"
        data-part="session-lead"
        data-lead=${session.id}
        style=${rowStyle(null, 0, kids, trouble)}
    >
        <button
            class="session lead"
            data-part="session-lead-button"
            title=${title}
            onClick=${() => onLead(session.id)}
        >
            <span class="session-mark">
                <span
                    class=${`state-mark ${sessionMark(session).shape}`}
                    style=${`--folder:${folderColor(session.cwd)}`}
                    aria-hidden="true"
                ></span>
            </span>
            <span class="session-title">${title}</span>
            <span class="session-side">
                <span class="fold-gap" aria-hidden="true">${familyCount(kids, trouble)}</span>
            </span>
        </button>
        ${familyButton(session.id, kids, trouble)}
    </div>`;
});

/**
 * What a lead has past the few shown in a Priority group: its family's index, filtered where it can. Recent's
 * linked shortcuts give their own index (`scope`), Back's target (`opener`), and `label`.
 */
const MoreRow = memo(function MoreRow({
    lead,
    count,
    filter,
    depth = 1,
    branches = null,
    scope = lead.id,
    opener = "more-" + lead.id,
    label = `${count} more linked sessions of ${lead.title ?? "New session"}`,
    first = null,
}) {
    return html`<div
        class="session-row family-more-row"
        data-part="session-more-family"
        style=${`--linked-depth:${depth}`}
    >
        <${SessionBranches} branches=${branches} />
        <button
            class="family-more"
            data-family-open=${opener}
            data-family-first=${first ?? undefined}
            aria-label=${label}
            onClick=${(event) => openFamily(scope, "", event.currentTarget, filter)}
        >
            +${count.toLocaleString()} more
        </button>
    </div>`;
});

/** Recent's linked shortcuts past their limit (`shortcutsMore`) as the props of a `MoreRow`, or `null`. */
function shortcutsMoreRow(more) {
    if (!more) {
        return null;
    }

    const what = { working: "working", pinned: "pinned" }[more.filter] ?? "pinned or working";
    const noun = more.count === 1 ? "linked session" : "linked sessions";
    const of = more.lead ? ` of ${more.lead.title ?? "New session"}` : "";

    return { ...more, opener: "more-shortcuts", label: `${more.count} more ${what} ${noun}${of}` };
}

/** A run can end long after its session moved up the list. Date the wait or run when known. */
function sessionTime(session, unseen) {
    if (session.waiting) {
        return session.approval?.at ?? session.card?.at ?? session.updatedAt;
    }

    if (session.busy) {
        return session.runAt ?? session.updatedAt;
    }

    return (session.failed || unseen ? session.endedAt : undefined) ?? session.updatedAt;
}

export function sessionAge(session, unseen) {
    return timeAgo(fromServer(sessionTime(session, unseen)));
}

/** The list and Home use the same terms. A run end does not say the task succeeded. */
export function sessionStatus(
    session,
    {
        failed = failing(session.subagents ?? {}),
        marked,
        unseen,
        unread,
        mark,
        slot,
        released = Boolean(worktreeReleasedOf(session)),
    },
) {
    if (session.waiting) {
        if (session.approval) {
            return session.approval.form
                ? { text: "Question", label: "Waiting for an answer" }
                : { text: "Approval", label: "Waiting for approval" };
        }

        return session.card ? { text: "Input", label: "Waiting for input" } : { text: "Waiting" };
    }

    if (session.failed && (unseen || marked)) {
        return { text: "Failed", label: "Failed, not read", alert: true };
    }

    if (failed > 0) {
        return { text: failed === 1 ? "Agent failed" : "Agents failed", alert: true };
    }

    if (session.limited !== undefined) {
        return { text: "At limit", label: mark.label };
    }

    if (mark.shape === "working" || session.background > 0) {
        if (mark.shape !== "working" && session.backgroundQueued === session.background) {
            return { text: "Queued" };
        }

        return slot === "working"
            ? null
            : {
                  text: "Working",
                  indicated: true,
                  label:
                      mark.shape === "working" ? mark.label : "Running commands in the background",
              };
    }

    if (session.failed) {
        return { text: "Failed" };
    }

    if (released) {
        return { text: "Released", label: "Worktree released, read-only" };
    }

    if (unseen) {
        return { text: session.stopped ? "Stopped" : "Run ended", showsUnread: true };
    }

    return unread || marked ? { text: unread ? "New chat" : "Unread", showsUnread: true } : null;
}

/**
 * One session: its folder's color in the shape of its state, its title, then work counts, who else is there,
 * and a state and time where they fit. Its folder, model, and tags are in its tooltip and its description; Appearance's
 * Session details (`rowDetails`) also shows the folder and the tags under the title.
 * Memoized (`memo`): it reads nothing of the store as it draws, only its props, which `AllSessions` works
 * out for it. `ago` draws it again as its time ago changes, `minute` as the minute turns (only for a row that shows a
 * call's age or a limit's time), and `extensionsRev` as extensions' chips and words change.
 */
function SessionRow({
    session,
    kids,
    details,
    trouble,
    index,
    number,
    ago,
    hit,
    needle,
    selected,
    folders,
    onPick,
    onSelect,
    onMenu,
    open,
    pinned,
    marked,
    unread,
    unseen,
    moving,
    home,
    meId,
    collabs,
    steers,
    depth,
    branches,
    crumb,
    slot,
    team,
    need,
    expanded,
    previewFolder,
    familyExpanded,
    onToggleFamily,
    answering,
    glow,
    ownCall,
    onReview,
    onAnswer,
    onDismiss,
    released = false,
    rowDetails = false,
    showTags = rowDetails,
    rowActions = NO_ACTIONS,
}) {
    // Where it rises in, in turn, when it is new to this page; null when it shows as it was.
    const [arrival] = useState(() => {
        const fresh = !shownRows.has(session.id) && index < RISING_ROWS && !depth;

        shownRows.add(session.id);

        return fresh ? index : null;
    });
    // A finger held on it, before its actions open: the list's press sets it, and only this row draws again.
    const [pressing, setPressing] = useState(false);
    const title = session.title ?? "New session";
    const draftId = useId();
    const aboutId = useId();
    const path = shortPath(session.cwd, home);
    const project =
        rowDetails && !folders && !details && !hit && !crumb && path && slot !== "needs"
            ? nameOf(path)
            : undefined;
    const markedTitle = withMark(title, needle);
    const subject = project ? html`<span class="session-name">${markedTitle}</span>` : markedTitle;
    const name = html`<${DraftLabel}
        session=${session}
        released=${released}
        labelId=${draftId}
    />${subject}`;
    const where = [
        !released && session.worktree ? `${path} ⎇ ${session.worktree.branch}` : path,
        session.model,
    ].filter(Boolean);
    // What extensions show on the row, under its title: tags only with Session details, other chips always.
    const allChips = sessionChips(session);
    const chips = showTags ? allChips : allChips.filter((chip) => chip.tag === undefined);
    const tags = allChips.flatMap((chip) => chip.tag ?? []).join(", ");
    const about = [...(folders ? where.reverse() : where), tags && `Tags: ${tags}`]
        .filter(Boolean)
        .join(" · ");

    const counts = session.subagents ?? {};
    const live = (counts.working ?? 0) + (counts.waiting ?? 0);
    const failed = failing(counts);
    // Failed subagents alone are not said again where the row's status says "Agent failed" (`sessionStatus`).
    const agentsSaid =
        failed > 0 &&
        !(session.failed && (unseen || marked)) &&
        !(slot === "working" && session.limited !== undefined);
    const fork = !session.waiting && (live > 0 || (failed > 0 && !agentsSaid));
    const person = collabs ? (session.people ?? []).find((each) => each.id !== meId) : undefined;
    const mark = stateMark(session, live > 0, marked, unseen, team);
    const ask = need === "ask" ? session.approval : undefined;
    const canReview = meId != null && steers;
    const previewLabel = canReview ? "Review" : "View";
    // A card Pi waits on, when no call waits for approval there: it opens where the card is.
    const card = need === "ask" && ask === undefined ? session.card : undefined;
    const names = (session.failedAgents ?? []).map((agent) => agent.name);
    const why =
        need === "ask"
            ? ask
                ? piQuestion(ask)
                    ? ask.subject
                    : `${ask.tool} · ${ask.subject}`
                : card && `Card · ${card.title}`
            : need === "failed"
              ? `Run failed${session.failure ? `: ${session.failure}` : ""}`
              : need === "agents"
                ? failed === 1 && names.length > 0
                    ? `Subagent ${names[0]} failed`
                    : `${failed} subagents failed`
                : undefined;
    // A failed subagent is dealt with by someone who steers; a failed run is only seen, which anyone can do.
    const dismisses =
        need === "failed" ||
        (need === "agents" && steers && (session.failedAgents ?? []).length > 0);
    const limit =
        slot === "working" && session.limited !== undefined
            ? formatWhen(fromServer(session.limited))
            : undefined;
    const status = limit
        ? null
        : sessionStatus(session, { failed, marked, unseen, unread, mark, slot, released });
    const label = status?.label ?? status?.text ?? mark.label;
    const timestamp = new Date(sessionTime(session, unseen)).toLocaleString();
    // One of them: the state's tooltip has the time.
    const showAge = !limit && !status;
    const tip = [title, why || status?.text, about].filter(Boolean).join(" · ");

    const inlineFold = Boolean(onToggleFamily && kids > 0);
    // Extensions' buttons on the row (`pocket.sessionAction` with `row`), not where Review or Dismiss is.
    const acts = slot === "needs" ? NO_ACTIONS : rowActions;
    const style = rowStyle(arrival, depth, kids, trouble, inlineFold);

    return html`<div
        class=${`session-row ${acts.length > 0 ? "with-acts" : ""} ${kids !== null ? "with-fold" : ""} ${arrival === null ? "" : "arriving"} ${slot === "needs" ? "needs-you" : ""} ${expanded ? "asking" : ""} ${glow ? "glow" : ""} ${open ? "active" : ""} ${selected ? "selected" : ""} ${pressing ? "pressing" : ""} ${moving ? "moving" : ""} ${marked ? "marked-unread" : ""} ${unseen ? "unseen" : ""} ${chips.length > 0 ? "with-chips" : ""} ${project ? "with-details" : ""}`}
        data-part="session-row"
        data-state=${ROW_STATES[mark.shape.split(" ")[0]]}
        data-id=${session.id}
        data-linked-depth=${depth > 0 ? depth : undefined}
        style=${acts.length > 0 ? [style, `--acts:${acts.length}`].filter(Boolean).join(";") : style}
        onKeyDown=${expanded ? closeReview : undefined}
    >
        <${SessionBranches} branches=${branches} />
        <button
            class=${`session ${unread ? "unread" : ""}`}
            data-part="session-button"
            aria-current=${open ? "page" : undefined}
            aria-describedby=${`${draftId} ${aboutId}`}
            onPointerDown=${(event) => onSelect(event, session.id, setPressing)}
            onClick=${(event) => onPick(event, session.id)}
            onContextMenu=${(event) => onMenu(event, session.id)}
            title=${tip}
        >
            <span class="session-mark">
                ${
                    selected
                        ? html`<span
                            class="state-check"
                            role="img"
                            aria-label=${label ? `Selected, ${label}` : "Selected"}
                        >
                            <${Icon} name="check" size=${9} />
                        </span>`
                        : html`<span
                            class=${`state-mark ${mark.shape}`}
                            data-part="session-mark"
                            style=${`--folder:${folderColor(session.cwd)}`}
                            role=${label ? "img" : undefined}
                            aria-label=${label || undefined}
                            aria-hidden=${label ? undefined : "true"}
                        ></span>`
                }
            </span>
            <span
                class=${`session-title ${hit || details ? "with-hit" : ""} ${details ? "with-context" : ""} ${crumb ? "with-crumb" : ""}`}
                data-project=${project}
            >
                ${
                    hit || details
                        ? html`<span class="session-name">${name}</span>
                            <span class="session-hit">
                                ${withMark([details, hit].filter(Boolean).join(" · "), needle)}
                            </span>`
                        : crumb
                          ? html`<span class="session-name">${name}</span>
                              <span class="session-hit session-crumb" data-part="session-crumb">
                                  ${crumb}
                              </span>`
                          : name
                }
            </span>
            <span class="session-side">
                ${
                    fork &&
                    html`<span
                        class=${`session-fork ${live > 0 ? "" : "failed"}`}
                        title=${subagentsTip(counts)}
                    >
                        <${Icon} name="fork" size=${10} />${live > 0 ? live : failed}
                    </span>`
                }
                ${
                    session.background > 0 &&
                    html`<span
                        class="session-background"
                        title=${`${session.background} ${session.background === 1 ? "command runs" : "commands run"} in the background`}
                    >
                        <${Icon} name="terminal" size=${10} />${session.background}
                    </span>`
                }
                ${
                    slot !== "needs" &&
                    !fork &&
                    person &&
                    html`<${Avatar} person=${person} size=${18} />`
                }
                ${
                    slot !== "needs" &&
                    (unread || marked) &&
                    !status?.showsUnread &&
                    html`<span
                        class="unread-dot"
                        title=${marked ? "Marked unread" : "New chat messages"}
                    ></span>`
                }
                ${
                    limit &&
                    html`<span
                        class="session-limit"
                        data-part="session-limit"
                        title=${`Next try at ${limit}`}
                    >
                        <${Icon} name="clock" size=${10} />${limit}
                    </span>`
                }
                ${
                    status &&
                    html`<span
                        class=${`session-status ${status.alert ? "failed" : status.indicated ? "indicated" : ""}`}
                        title=${timestamp}
                        aria-hidden="true"
                    >${status.text}</span>`
                }
                ${showAge && html`<span class="session-time" title=${timestamp}>${ago}</span>`}
                ${
                    number !== undefined &&
                    number < 9 &&
                    html`<kbd class="session-num">${number + 1}</kbd>`
                }
                ${
                    kids !== null &&
                    html`<span class="fold-gap" aria-hidden="true">
                        ${familyCount(kids, trouble, inlineFold)}
                    </span>`
                }
            </span>
        </button>
        <span id=${aboutId} hidden>${about}</span>
        ${
            kids !== null &&
            familyButton(session.id, kids, trouble, {
                expanded: familyExpanded,
                onToggle: onToggleFamily,
            })
        }
        ${
            chips.length > 0 &&
            html`<span class="session-chips" data-part="session-chips">
                ${chips.map((chip) =>
                    chip.run
                        ? html`<button
                            key=${chip.key}
                            type="button"
                            class="session-chip"
                            data-part="session-chip"
                            title=${chip.title}
                            onClick=${chip.run}
                        >
                            <span class="session-chip-text">${chip.label}</span>
                        </button>`
                        : chip.more
                          ? html`<button
                                key=${chip.key}
                                type="button"
                                class="session-chip more"
                                data-part="session-chip"
                                title=${chip.title}
                                aria-label=${`${chip.label} more: ${chip.title}`}
                                onClick=${(event) => {
                                    event.stopPropagation();
                                    notify("info", chip.title);
                                }}
                            >
                                <span class="session-chip-text">${chip.label}</span>
                            </button>`
                          : html`<span
                                key=${chip.key}
                                class="session-chip"
                                data-part="session-chip"
                                title=${chip.title}
                                onPointerDown=${(event) => onSelect(event, session.id, setPressing)}
                                onClick=${(event) => onPick(event, session.id)}
                                onContextMenu=${(event) => onMenu(event, session.id)}
                            >
                                <span class="session-chip-text">${chip.label}</span>
                            </span>`,
                )}
            </span>`
        }
        ${
            acts.length > 0 &&
            html`<span class="session-actions" data-part="session-actions">
                ${acts.map(
                    (action) =>
                        html`<button
                            key=${action.key}
                            type="button"
                            class="session-act"
                            data-part="session-action"
                            title=${action.title}
                            aria-label=${action.title}
                            onClick=${() => action.run([session.id])}
                        >
                            <${Icon} path=${action.iconPath} size=${14} />
                        </button>`,
                )}
            </span>`
        }
        ${
            need === "ask" &&
            ask &&
            html`<span class="session-quick" data-part="session-quick">
                <button
                    class="quick-pill attn"
                    data-part="session-review"
                    data-review=${session.id}
                    aria-label=${`${previewLabel}: ${title}`}
                    aria-expanded=${expanded}
                    onClick=${() => onReview(session.id)}
                >
                    ${previewLabel}
                </button>
            </span>`
        }
        ${
            card &&
            html`<span class="session-quick" data-part="session-quick">
                <button
                    class="quick-pill attn"
                    data-part="session-card"
                    title="Open the card Pi waits on"
                    onClick=${() => navigate(card.conversationId)}
                >
                    Open
                </button>
            </span>`
        }
        ${
            need !== null &&
            need !== "ask" &&
            dismisses &&
            html`<span class="session-quick" data-part="session-quick">
                <button
                    class="quick-pill dismiss"
                    data-part="session-dismiss"
                    title=${`Dismiss: ${why}`}
                    aria-label=${`Dismiss: ${why}`}
                    onClick=${() => onDismiss(session.id)}
                >
                    <${Icon} name="close" size=${12} /><span>Dismiss</span>
                </button>
            </span>`
        }
        ${
            expanded &&
            ask &&
            html`<${NeedAsk}
                session=${session}
                ask=${ask}
                folder=${previewFolder}
                meId=${meId}
                steers=${canReview}
                ownCall=${ownCall}
                answering=${answering}
                onReview=${onReview}
                onAnswer=${onAnswer}
            />`
        }
    </div>`;
}

// Only the standard question has a generic title. Keep custom form titles and all tool evidence.
const piQuestion = (ask) =>
    ask.form && ask.tool === "ask" && ask.subject === "Pi asks" && ask.reason?.trim();

// Never expand a folder to a private path to resolve a collision.
function previewFolder(asking, sessions, home) {
    const session = asking == null ? null : sessions.find((each) => each.id === asking);

    if (!session?.cwd) {
        return "";
    }

    const folder = nameOf(shortPath(session.cwd, home));
    const ambiguous = sessions.some(
        (other) =>
            !other.archived &&
            other.cwd &&
            other.cwd !== session.cwd &&
            nameOf(shortPath(other.cwd, home)) === folder,
    );

    return ambiguous ? "" : folder;
}

/** A command that does not show whole is not allowed from here. Forms open where they wait. */
function NeedAsk({ session, ask, folder, meId, steers, ownCall, answering, onReview, onAnswer }) {
    const panel = useRef(null);
    const inTranscript = () =>
        !store.state.board &&
        !store.state.page &&
        viewSynced(ask.conversationId) &&
        store.state.view.approvals?.some((each) => each.id === ask.id);

    const fold = () => {
        if (panel.current?.contains(document.activeElement)) {
            panel.current.parentElement
                .querySelector("[data-review]")
                ?.focus({ preventScroll: true });
        }

        onReview(session.id);
    };

    // Open or the session title can lead to the card. Keep Review until that same call arrives,
    // and let the person open Review again while the card is already there.
    useLayoutEffect(() => {
        let shown = inTranscript();

        return store.subscribe(() => {
            const previous = shown;

            shown = inTranscript();

            if (!previous && shown) {
                fold();
            }
        });
    }, [ask.id, ask.conversationId]);

    const open = (event) => {
        const alreadyHere = inTranscript();

        openApproval(ask, event);

        if (alreadyHere) {
            fold();
        }
    };

    const whole = wholeOnTile(ask);
    const ago = timeAgo(fromServer(ask.at));
    const question = piQuestion(ask);
    const restriction =
        ask.form && ask.requestedBy && ask.requestedBy !== meId
            ? "You can decline, but not answer."
            : !ask.form && ownCall
              ? "You can deny, but not allow."
              : "";
    const tooLong =
        ask.form || whole ? "" : `${ask.reason ? " · " : ""}too long to allow from here`;

    return html`<div class="need-ask" data-part="session-ask" ref=${panel}>
        ${
            !question &&
            html`<div
                class=${`need-command ${whole ? "" : "long"}`}
                data-part="session-ask-command"
                title=${ask.subject}
            >
                <code>
                    <span class="need-tool"><${Icon} name="shield" size=${11} />${ask.tool}</span>
                    ${ask.subject}
                </code>
            </div>`
        }
        <div
            class=${question ? "need-question" : "need-why"}
            data-part="session-ask-reason"
            title=${question ? ask.subject : undefined}
        >${ask.reason}${tooLong}</div>
        ${steers && restriction && html`<div class="need-why">${restriction}</div>`}
        <div class="need-foot">
            <span class="need-context">
                ${
                    folder &&
                    html`<span class="need-project" title=${`Session folder: ${folder}`}>
                        <${Icon} name="folder" size=${12} />${folder}
                    </span>`
                }
                <span class="need-age">
                    ${ago === "now" ? "just now" : `${ago} ago`}
                </span>
                ${ask.count > 1 && html`<span>+${ask.count - 1} more</span>`}
                ${
                    !steers &&
                    html`<span>${meId == null ? "Checking access…" : "Read-only for you"}</span>`
                }
            </span>
            ${
                steers &&
                !ask.form &&
                html`<button
                    class="need-button"
                    data-part="session-deny"
                    disabled=${answering}
                    onClick=${() => onAnswer(session.id, ask.id, false)}
                >
                    Deny
                </button>`
            }
            ${
                steers &&
                ask.form &&
                html`<button
                    class="need-button"
                    data-part="session-decline"
                    title="Decline it from here; answer it where it waits"
                    disabled=${answering}
                    onClick=${() => onAnswer(session.id, ask.id, false)}
                >
                    Decline
                </button>`
            }
            ${
                steers && !ask.form && whole && !ownCall
                    ? html`<button
                          class="need-button primary"
                          data-part="session-allow"
                          disabled=${answering}
                          onClick=${() => onAnswer(session.id, ask.id, true)}
                      >
                          Allow
                      </button>`
                    : html`<button
                          class="need-button primary"
                          data-part="session-ask-open"
                          title=${ask.form ? "See the question" : "See the whole call where it waits"}
                          onClick=${open}
                      >
                          Open
                      </button>`
            }
        </div>
    </div>`;
}

function closeReview(event) {
    if (event.key !== "Escape" || event.defaultPrevented) {
        return;
    }

    const review = event.currentTarget.querySelector("[data-review]");

    event.preventDefault();
    event.stopPropagation();
    review?.focus({ preventScroll: true });
    review?.click();
}

/** A row draws again when what it shows changes. Its place (`index`) counts only as it mounts, for its rise-in. */
const MemoRow = memo(SessionRow, ["index"]);

/**
 * Sessions in groups: pinned, then by day or by folder. While searching, one flat list of matches. `today` is when
 * today began, and changes the day groups as days pass.
 */
function groupsOf(shown, { tab, needle, home, pinned, today, workspaces = null }) {
    if (needle !== "" || tab === "archived") {
        return [{ key: "flat", label: needle ? "Matches" : "Archived", rows: shown }];
    }

    const groups = [];
    const pins = new Set(pinned);
    const byId = new Map(shown.map((session) => [session.id, session]));
    const first = pinned.map((id) => byId.get(id)).filter(Boolean);

    if (first.length > 0) {
        groups.push({ key: "pinned", label: "Pinned", rows: first });
    }

    const rest = shown.filter((session) => !pins.has(session.id));

    if (tab === "folders" && workspaces) {
        const inside = new Map(workspaces.map((workspace) => [workspace, []]));

        for (const session of rest) {
            inside.get(workspaceOf(session))?.push(session);
        }

        return [
            ...groups,
            ...workspaces.map((workspace) => ({
                key: `workspace:${workspace.id}`,
                label: html`<${WorkspaceMark} item=${workspace} /><b
                        title=${workspace.folders.map((folder) => shortPath(folder, home)).join("\n")}
                    >${workspace.name}</b>`,
                workspace,
                rows: inside.get(workspace),
            })),
        ];
    }

    const byKey = new Map();

    for (const session of rest) {
        const day = tab === "folders" ? "" : dayGroup(session.updatedAt, today);
        const folder = workspacesOn() ? sourceFolder(session) : session.cwd;
        const key = tab === "folders" ? `dir:${folder}` : `day:${day}`;

        if (!byKey.has(key)) {
            byKey.set(key, {
                key,
                label:
                    tab === "folders"
                        ? html`<${FolderName} path=${shortPath(folder, home)} />`
                        : day,
                rows: [],
            });
        }

        byKey.get(key).rows.push(session);
    }

    return [...groups, ...byKey.values()];
}

/**
 * The marker under the open tab, measured again when `at` changes and as the tabs resize: in a component of its own, so
 * that a resize, a sidebar's drag at every frame, draws only the marker and not the whole list.
 */
function TabMarker({ tabs, at }) {
    return html`<${Slide} box=${useSlide(tabs, "button.on", "x", at)} axis="x" />`;
}

const TABS = [
    ["priority", "Priority", "shield"],
    ["recent", "Recent", "clock"],
    ["folders", "Folders", "folder"],
    ["archived", "Archived", "archive"],
];

const tabOf = (group) =>
    group === "folder" ? "folders" : group === "priority" ? "priority" : "recent";

/**
 * What the full list searched for and how far it was scrolled, kept while the tab lives: on a phone the list goes when a
 * session opens, and back from the session shows it again as it was.
 */
const listKept = { query: "", scroll: {}, folds: new Set() };
const drawerKept = { folds: new Set() };

addEventListener("pocket:signedOut", () => {
    for (const kept of [listKept, drawerKept]) {
        kept.folds = new Set();
    }
});
const OPEN_ROWS = ".session-group:not(.kept, .closed) .session-row";
const VISIBLE_SESSION = `${OPEN_ROWS}[data-id] > .session`;

/** Move focus only. Enter or Space opens the session or changes tabs. Leave Alt+arrows to the app. */
function moveFocus(event) {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.isComposing) {
        return;
    }

    const tabs = event.currentTarget.matches("[role=tablist]");
    const keys = tabs ? ["ArrowLeft", "ArrowRight", "Home", "End"] : ["ArrowUp", "ArrowDown"];
    const selector = tabs ? "[role=tab]" : `${OPEN_ROWS} > :is(.session, .family-more)`;

    if (!keys.includes(event.key) || !event.target.matches(selector)) {
        return;
    }

    const buttons = [...event.currentTarget.querySelectorAll(selector)];
    const index = buttons.indexOf(event.target);
    const next = {
        ArrowLeft: (index + buttons.length - 1) % buttons.length,
        ArrowRight: (index + 1) % buttons.length,
        Home: 0,
        End: buttons.length - 1,
        ArrowUp: index - 1,
        ArrowDown: index + 1,
    }[event.key];

    if (index >= 0 && buttons[next]) {
        event.preventDefault();
        buttons[next].focus();
    }
}

/**
 * Rows are `ROW_FLOOR` px tall at least. As the list's rows change wholly (it opens, another tab, a search starts or
 * ends), a screenful of them draws at once (`firstRows`), and the rest follow, `ROWS_PER_FRAME` at each frame: hundreds
 * of rows held the first frame up. They draw down to where the list was scrolled at once, as it opens and for a tab.
 */
const ROW_FLOOR = 28;
const ROWS_PER_FRAME = 40;
const firstRows = () => Math.ceil(innerHeight / ROW_FLOOR);

/** A linked shortcut can disappear above the parent as its children appear below. Walk out
 * from the button to the visible edges only; neighboring groups move as a unit. */
function foldPositions(button, box) {
    const positions = new Map();
    const bounds = box.getBoundingClientRect();
    const row = button.closest(".session-row");
    const group = row.closest(".session-group");

    for (const node of [row, group]) {
        for (const direction of ["previousElementSibling", "nextElementSibling"]) {
            for (let each = node[direction]; each; each = each[direction]) {
                const { top, bottom } = each.getBoundingClientRect();

                if (top >= bounds.bottom || bottom <= bounds.top) {
                    break;
                }

                positions.set(each, top);
            }
        }
    }

    positions.set(row, row.getBoundingClientRect().top);
    positions.set(group.firstElementChild, group.firstElementChild.getBoundingClientRect().top);

    return positions;
}

/**
 * How long the search's matches past the first screenful wait after a key: each key then changes the screenful only,
 * and the rest come once the typing pauses.
 */
const TYPING_PAUSE = 300;

/** Whether `after` holds the same values as `before`, key by key (both with the same keys). */
function sameValues(before, after) {
    for (const key in after) {
        if (!Object.is(before[key], after[key])) {
            return false;
        }
    }

    return true;
}

/** The rows a view drew last time (`drawnRows`), if they read all else as this draw does (`shared`); else none. */
function rowsBefore(before, view, shared) {
    return before[view] && shared.every((value, at) => Object.is(value, before[view].shared[at]))
        ? before[view].rows
        : new Map();
}

/** The store's keys rows depend on, through what `AllSessions` works out for them (`LIST_KEYS` but the sessions). */
const ROW_KEYS = [
    "server",
    "me",
    "pinned",
    "unread",
    "moving",
    "conversationId",
    "over",
    "chatRead",
    "chatReads",
    "peekSeen",
    "extensionsRev",
];

function AllSessions({
    compact = false,
    explorer = null,
    canFind = false,
    inert = false,
    location = compact ? "drawer" : "home",
}) {
    const { sessionsLoaded, server, pinned } = store.state;
    const grouped = !explorer && workspacesOn();
    const workspace = explorer ? null : currentWorkspace();
    const canStart = canSteer() && !scoped();
    const [query, setQueryState] = useState(
        () =>
            explorer?.query ??
            (compact ? (store.state.drawerReturn?.sideQuery ?? "") : listKept.query),
    );
    // A search looks everywhere, whichever workspace shows.
    const only = query.trim() === "" ? workspace : null;
    const sessions = useMemo(
        () =>
            only
                ? store.state.sessions.filter((each) => workspaceOf(each)?.id === only.id)
                : store.state.sessions,
        [store.state.sessions, store.state.workspaces, only?.id],
    );
    const team = teamOf(sessions);
    const [page, setPage] = useState(explorer?.page ?? 0);
    const [filter, setFilter] = useState(explorer?.filter ?? "all");
    const [sort, setSort] = useState(explorer?.sort ?? "new");
    const [chosenTab, setTabState] = useState(
        () => (compact && store.state.drawerReturn?.sideTab) || tabOf(prefs().group),
    );
    // In a workspace the third tab has its folders, when there is more than one.
    const tabList = TABS.filter(
        ([key]) => key !== "folders" || !workspace || workspace.folders.length > 1,
    );
    const tab = tabList.some(([key]) => key === chosenTab) ? chosenTab : "recent";
    const groupedBefore = useRef(grouped);

    // Appearance's choice opens the tab that shows it.
    useLayoutEffect(() => {
        if (groupedBefore.current !== grouped) {
            groupedBefore.current = grouped;
            setTabState(tabOf(prefs().group));
        }
    }, [grouped]);

    useLayoutEffect(() => {
        if (compact && store.state.drawerReturn) {
            store.note({ drawerReturn: null });
        }
    }, []);
    const [closed, setClosed] = useState(readClosed);
    const folds = explorer ? null : compact ? drawerKept : listKept;
    const fresh = !folds || (compact && !store.state.drawerReturn);
    const [expandedFamilies, setExpandedFamilies] = useState(() =>
        fresh ? new Set() : folds.folds,
    );

    if (folds) {
        folds.folds = expandedFamilies;
    }

    const foldAnchor = useRef(null);
    const stopFold = useRef(null);
    const [asking, setAsking] = useState(null);
    const [answered, setAnswered] = useState(() => new Set());
    const [moved, setMoved] = useState(null);
    const [focusReview, setFocusReview] = useState(null);
    const [allNeeds, setAllNeeds] = useState(false);
    const opened = useRef({ id: null, slot: null, asked: false });
    const slotsShown = useRef(new Map());
    const askOrder = useRef([]);
    const openId = markedOpen();
    const tree = familyIndex(sessions);
    const [selected, setSelectedState] = useState(() => new Set());
    // Taps select rows instead of opening them: a selection started from a long press's sheet, on a touch screen.
    const [tapSelects, setTapSelects] = useState(false);
    // The selection as drags and clicks see it between renders; the row a Shift+click extends from; the row a Ctrl/⌘ press
    // already selected, whose click then does nothing; the rows in view, in order.
    const picked = useRef(selected);
    const anchor = useRef(null);
    const held = useRef(null);
    const visible = useRef([]);
    const list = useRef(null);
    const tabs = useRef(null);
    const needle = query.trim().toLowerCase();
    const archived = explorer ? filter === "archived" : tab === "archived";
    const searching = needle !== "";
    // How many rows draw now in each view, in its order (`firstRows`): the list's (`base`), again from the start with
    // each tab, and a search's (`matches`), with each search.
    const fills = useRef(null);
    const [, grow] = useState(0);
    // The list's sections while a search hides them (`Kept`), not drawn again until it ends.
    const wasSearching = useRef(false);
    // When a key last changed the search: its matches past the first screenful wait until the typing pauses.
    const typedAt = useRef(0);
    // What the search matched, marked by the browser (`searchMarks`).
    const marks = useRef([]);
    const drawnRows = useRef({ base: null, matches: null });
    // Each tab and the current search have separate positions. A short result must not erase the
    // position in the long list behind it. The drawer keeps its own positions until it closes.
    const scroll = useRef(compact || explorer ? {} : listKept.scroll).current;
    const scrollKey = searching ? "matches" : tab;
    const startFill = (key) => ({ rows: firstRows() + Math.ceil((scroll[key] ?? 0) / ROW_FLOOR) });

    if (fills.current?.tab !== tab) {
        fills.current = { tab, base: startFill(tab), matches: null };
    }

    fills.current.matches = searching ? (fills.current.matches ?? startFill("matches")) : null;

    const setQuery = (next) => {
        setPage(0);

        if (explorer) {
            explorer.query = next;
            explorer.page = 0;
        } else if (!compact) {
            listKept.query = next;
        }

        scroll.matches = 0;
        typedAt.current = performance.now();
        setQueryState(next);
    };

    useLayoutEffect(() => {
        if (!sessionsLoaded || !explorer?.seek || (!found && !base)) {
            return;
        }

        const at = (found ?? base).shown.findIndex((session) => session.id === explorer.focus);

        explorer.seek = false;

        if (at >= PAGE_SIZE) {
            explorer.page = Math.floor(at / PAGE_SIZE);
            setPage(explorer.page);
        }
    }, [sessionsLoaded]);

    useEffect(() => {
        list.current
            ?.querySelector('[data-id="' + CSS.escape(String(explorer?.focus)) + '"] .session')
            ?.focus();
    }, [page]);

    // Scrolled back to where it was, once its rows are there.
    useLayoutEffect(() => {
        if (sessionsLoaded && list.current && explorer) {
            list.current.scrollTop = explorer.scroll;
            const target =
                explorer.focus == null
                    ? null
                    : list.current.querySelector(
                          '[data-id="' + CSS.escape(String(explorer.focus)) + '"] .session',
                      );

            (target ?? list.current.closest(".sessions").querySelector(".family-heading")).focus({
                preventScroll: true,
            });
        }
    }, [sessionsLoaded]);

    useLayoutEffect(() => {
        if (!explorer && sessionsLoaded && list.current) {
            list.current.scrollTop = scroll[scrollKey] ?? 0;
        }
    }, [sessionsLoaded, tab, query]);

    const setSelected = (next) => {
        picked.current = next;
        setSelectedState(next);

        if (next.size === 0) {
            setTapSelects(false);
        }
    };

    // What Select in a held row's sheet does here; and what lets go of a press under way.
    const startSelect = useRef(null);
    const unpress = useRef(null);

    startSelect.current = {
        select: (id) => {
            anchor.current = id;
            setSelected(new Set([...picked.current, id]));
            setTapSelects(true);
        },
        clear: () => clearSelection(),
        count: () => picked.current.size,
    };

    useEffect(
        () => () => {
            unpress.current?.();

            if (pressedIn === startSelect) {
                pressedIn = null;
            }
        },
        [],
    );

    const clearSelection = () => {
        anchor.current = null;
        setSelected(new Set());
    };

    const switchList = (direction) => {
        if (list.current && motionLevel() !== "reduced") {
            list.current.dataset.switch = direction;
        }
    };

    const setTab = (next) => {
        if (next !== tab) {
            const index = (name) => TABS.findIndex(([key]) => key === name);

            scroll.matches = 0;
            switchList(index(next) < index(tab) ? "left" : "right");
        }

        setTabState(next);
        clearSelection();

        if (next !== "archived") {
            setPrefs({
                group: next === "folders" ? "folder" : next === "priority" ? "priority" : "recent",
            });
        }
    };

    const shownWorkspace = useRef(workspace?.id);

    // Another workspace is another list: it starts at its top, with nothing selected.
    useLayoutEffect(() => {
        if (shownWorkspace.current !== workspace?.id) {
            shownWorkspace.current = workspace?.id;
            Object.assign(scroll, { recent: 0, priority: 0, folders: 0, archived: 0 });

            // A person's own view of the list can leave its rows out.
            if (list.current) {
                list.current.scrollTop = 0;
            }

            clearSelection();
            switchList("filter");
        }
    }, [workspace?.id]);

    // What changes the list's rows: the sessions and pins, the tab and the search, extensions' filters and words
    // (`extensionsRev`), and the day, which moves sessions between the day groups. Worked out again only when one of
    // them changes, not on every draw.
    const { extensionsRev, unread, peekSeen, chatReads, chatRead } = store.state;
    const minute = useMinute();
    const today = useMemo(todayStart, [minute]);
    const home = server?.home;

    const pins = useMemo(() => new Set(pinned), [pinned]);
    const askFolder = useMemo(
        () => previewFolder(asking, sessions, home),
        [asking, sessions, home],
    );
    // Use the access-filtered list, not the visible rows: a search or a fold must not change the context.
    const repeated = useMemo(() => {
        const folders = new Map();
        const titles = new Set();

        for (const session of sessions) {
            if (Boolean(session.archived) !== archived || !session.title) {
                continue;
            }

            if (folders.has(session.title) && folders.get(session.title) !== session.cwd) {
                titles.add(session.title);
            }

            folders.set(session.title, session.cwd);
        }

        return titles;
    }, [sessions, archived]);
    const attention = useMemo(
        () => familyAttention(tree, needOf),
        [tree, unread, peekSeen, server],
    );

    // The third tab with every workspace: a group each. A linked session is in its lead's, a worktree's in its folder's.
    const byWorkspace = grouped && !workspace;
    const folderOf = grouped
        ? byWorkspace
            ? (session) => workspaceOf(session)?.id
            : sourceFolder
        : undefined;

    const listFor = (needle) => {
        const kept = sessionFilterTest();
        const ancestry = needle ? ancestorMatches(tree, needle) : null;
        const work = (s) => !s.archived && (pins.has(s.id) || atWork(s));
        const needs = (s) => !s.archived && needOf(s);
        const scope = explorer?.scope;
        const lead = scope && tree.nodes.get(Number(scope));
        const shown = sessions.filter((s) => {
            const node = tree.nodes.get(s.id);

            if (Boolean(s.archived) !== archived || (kept && !kept(s))) {
                return false;
            }

            if (
                scope &&
                !(
                    scope === "all" ||
                    (scope === "work" && work(s)) ||
                    (scope === "attention" && needs(s)) ||
                    belongsTo(node, lead)
                )
            ) {
                return false;
            }

            if (
                explorer &&
                !(
                    filter === "all" ||
                    (filter === "archived" && s.archived) ||
                    (filter === "pinned" && pins.has(s.id)) ||
                    (filter === "working" && atWork(s)) ||
                    (filter === "attention" && needs(s))
                )
            ) {
                return false;
            }

            return !needle || ancestry.has(node) || haystackOf(s, home).includes(needle);
        });

        // Linked shortcuts count and mark the ones past their limit (`overflow`) too.
        const groupRows = ({ overflow = [], ...group }) => {
            const rows = group.rows.map((session) => ({ session }));
            const hidden = [...rows, ...overflow.map((session) => ({ session }))];

            return { ...group, rows, total: hidden.length, hidden };
        };

        if (explorer || needle) {
            if (explorer && sort === "priority") {
                shown.sort(needOrder(store.state));
            } else if (explorer && sort === "old") {
                shown.sort((a, b) => a.updatedAt - b.updatedAt || a.id - b.id);
            } else {
                shown.sort((a, b) => b.updatedAt - a.updatedAt || a.id - b.id);
            }

            const last = Math.max(0, Math.ceil(shown.length / PAGE_SIZE) - 1);
            const at = explorer ? Math.min(last, page) : 0;
            const rows = shown.slice(at * PAGE_SIZE, (at + 1) * PAGE_SIZE);

            return {
                shown,
                kept,
                groups: [groupRows({ key: "flat", label: "Sessions shown", rows })],
                at,
                last,
            };
        }

        if (tab === "priority" && needle === "") {
            const openId = markedOpen();

            if (opened.current.id !== openId) {
                opened.current = {
                    id: openId,
                    slot: slotsShown.current.get(openId) ?? null,
                    asked: false,
                };
            }

            if (shown.some((session) => session.id === openId && session.waiting)) {
                opened.current.asked = true;
            }

            const { groups, slots } = priorityGroups(
                shown,
                { state: store.state, collabs: collab(), answered, team },
                opened.current,
                tree,
            );

            slotsShown.current = slots;
            askOrder.current = groups
                .filter((group) => group.slot === "needs")
                .flatMap((group) => group.rows.map((row) => row.session))
                .filter((session) => session.waiting && session.approval)
                .map((session) => session.id);

            return { shown, kept, groups };
        }

        const { shortcuts, overflow, roots } = recentRows(
            shown,
            tree,
            pinned,
            openId,
            expandedFamilies,
        );
        const recent = tab === "recent";
        const folders = tab === "folders";
        const topRows = recent
            ? roots
            : folders
              ? folderRoots(shown, tree, pinned, folderOf)
              : shown;
        const groups = groupsOf(topRows, {
            tab,
            needle,
            home,
            pinned,
            today,
            workspaces: byWorkspace ? listWorkspaces() : null,
        });

        if (recent && shortcuts.length) {
            groups.unshift({
                key: "linked-shortcuts",
                label: "Linked shortcuts",
                rows: shortcuts,
                overflow,
                more: shortcutsMoreRow(shortcutsMore(overflow, tree, pinned)),
            });
        }

        return {
            shown,
            kept,
            groups: groups.map(groupRows),
            work: shown.filter(work).length,
            needs: shown.filter(needs).length,
        };
    };

    const from = [
        sessions,
        pinned,
        tab,
        home,
        today,
        extensionsRev,
        explorer,
        page,
        filter,
        sort,
        unread,
        peekSeen,
        chatReads,
        chatRead,
        markedOpen(),
        store.state.server,
        answered,
        expandedFamilies,
        store.state.workspaces,
        byWorkspace,
        grouped,
    ];
    // The list as it is with no search (`base`), and a search's matches (`found`): a search keeps the list, hidden.
    const base = useMemo(
        () => (explorer && searching ? null : listFor("")),
        [...from, !!explorer && searching],
    );
    const found = useMemo(() => (searching ? listFor(needle) : null), [...from, needle]);
    const { shown, kept, groups, at = 0, last = 0 } = found ?? base;
    const shownIds = useMemo(() => new Set(shown.map((session) => session.id)), [shown]);
    const expandConfig = useMemo(
        () =>
            !explorer && !searching && (tab === "recent" || tab === "folders")
                ? {
                      tree,
                      expanded: expandedFamilies,
                      shownIds,
                      sameFolder: tab === "folders",
                      folderOf,
                      exclude: tab === "folders" ? pins : null,
                      canExpand: (group) => group.key !== "linked-shortcuts",
                  }
                : null,
        [explorer, searching, tab, tree, expandedFamilies, shownIds, pins, byWorkspace, grouped],
    );

    const onlyQuiet =
        !explorer &&
        tab === "priority" &&
        base?.groups.length === 1 &&
        base.groups[0].slot === "quiet";

    // Folded groups: a group's key is in `closed`; Quiet starts folded unless it is the only Priority group, and `!key` there says it was opened.
    const isClosed = (key) =>
        key !== "flat" &&
        (closed.has(key) ||
            (FOLDED_AT_FIRST.has(key) &&
                !(key === "priority:quiet" && onlyQuiet) &&
                !closed.has(`!${key}`)));

    // Expand and sort a family once, not again for each frame that draws another batch of its rows.
    const views = useMemo(
        () =>
            new Map(
                groups.map((group) => [group, groupView(group, asking, allNeeds, expandConfig)]),
            ),
        [groups, asking, allNeeds, expandConfig],
    );
    const total = groups.reduce((sum, group) => sum + views.get(group).rows.length, 0);

    // The rest of the rows of the view that shows, a frame's worth at a time, until all are in.
    useLayoutEffect(() => {
        const fill = searching ? fills.current.matches : fills.current.base;

        if (fill.rows >= total) {
            fill.rows = Math.max(firstRows(), total);

            return undefined;
        }

        let frame = 0;

        const more = () => {
            frame = requestAnimationFrame(() => {
                fill.rows += ROWS_PER_FRAME;
                grow((count) => count + 1);
            });
        };

        const typing = searching ? typedAt.current + TYPING_PAUSE - performance.now() : 0;
        let timer = 0;

        if (typing > 0) {
            timer = setTimeout(more, typing);
        } else {
            more();
        }

        return () => {
            clearTimeout(timer);
            cancelAnimationFrame(frame);
        };
    });
    // Marked again after each draw while it searches, as rows come and go.
    useLayoutEffect(() => {
        if (searchMarks) {
            markMatches(list.current, needle, marks.current);
        }
    });
    useEffect(
        () => () => {
            if (searchMarks) {
                markMatches(null, "", marks.current);
            }
        },
        [],
    );

    visible.current = useMemo(
        () =>
            groups.flatMap((group) =>
                isClosed(group.key) ? [] : views.get(group).rows.map(({ session }) => session.id),
            ),
        [groups, closed, views, onlyQuiet],
    );
    const chosen = useMemo(() => {
        if (selected.size === 0) {
            return [];
        }

        // A row a fold hides is not chosen: an action runs only on rows the person can see were picked.
        const rows = new Set(
            groups.flatMap((group) => views.get(group).rows.map(({ session }) => session.id)),
        );

        return shown
            .filter((session) => selected.has(session.id) && rows.has(session.id))
            .map((session) => session.id);
    }, [shown, groups, selected, views]);
    // Taps select while the bar shows: not for rows selected and then hidden (archived, searched away, or folded).
    const tapping = tapSelects && chosen.length > 0;
    const order = workspaceOrder();
    const numbers = useMemo(
        () => new Map(order.map((session, index) => [session.id, index])),
        [order],
    );

    /** The rows from `from` to `to` as they show, or just `to` when either is out of view. */
    const span = (from, to) => {
        const ids = visible.current;
        const a = ids.indexOf(from);
        const b = ids.indexOf(to);

        return a === -1 || b === -1 ? [to] : ids.slice(Math.min(a, b), Math.max(a, b) + 1);
    };

    /**
     * A plain click opens the session. Shift+click selects from the last row picked (or the open one) to this row;
     * Ctrl/⌘+Enter on a focused row selects it or lets it go.
     */
    const pick = (event, id) => {
        // A Ctrl/⌘ press already selected, or a touch moved too far to count as a tap.
        if (held.current === id && event.detail > 0) {
            held.current = null;

            return;
        }

        if (event.shiftKey) {
            // From the last row picked, or else the open session, if it shows; or else from this row on.
            if (!visible.current.includes(anchor.current)) {
                const open = markedOpen();

                anchor.current = visible.current.includes(open) ? open : id;
            }

            setSelected(new Set([...picked.current, ...span(anchor.current, id)]));

            return;
        }

        if (event.ctrlKey || event.metaKey || tapping) {
            const next = new Set(picked.current);

            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }

            anchor.current = id;
            setSelected(next);

            return;
        }

        clearSelection();

        if (explorer) {
            explorer.focus = id;
            explorer.scroll = list.current.scrollTop;
        }

        navigate(id);
    };

    /** A family's lead in Priority opens its session. */
    const openLead = (id) => {
        clearSelection();
        navigate(id);
    };

    /**
     * A finger (or a pen) held on a row opens its actions in a sheet, as a right-click does with a mouse. The row shows the press while it is held; moving (a scroll, a drag) lets it go. The click the lift
     * may then make, on the row or on the scrim that rose under it, does nothing. While the finger is held nothing on
     * the page can be selected: the sheet rises under the finger, and Android's own long press would otherwise select
     * the word there and raise its Copy bar over the sheet.
     */
    const press = (event, id, setPressing) => {
        const session = sessions.find((each) => each.id === id);

        // Nothing to offer: an archived session, for someone who cannot bring it back.
        if (!session || (session.archived && !canSteer())) {
            return;
        }

        const { pointerId, clientX: x, clientY: y, currentTarget } = event;
        let fired = false;
        let after = 0;
        const root = document.documentElement;
        const shows = setTimeout(() => setPressing(true), PRESS_SHOWS_MS);

        const open = setTimeout(() => {
            // A filter, route change or another person can remove the row under the finger.
            if (
                !currentTarget.isConnected ||
                !store.state.sessions.some((each) => each.id === id)
            ) {
                return stop();
            }

            fired = true;
            setPressing(false);
            pressedIn = startSelect;
            // Over the drawer, which stays: Select goes on there.
            store.set({ sheet: { type: "session", id } });
        }, PRESS_MS);

        const move = (each) => {
            if (
                each.pointerId === pointerId &&
                !fired &&
                Math.hypot(each.clientX - x, each.clientY - y) >= PRESS_SLOP
            ) {
                cancel();
            }
        };

        const lift = (each) => {
            if (each.pointerId !== pointerId) {
                return;
            }

            if (!fired) {
                return stop();
            }

            // The lift's click comes at once, if at all; the next press is someone else's tap.
            removeEventListener("pointerup", lift, true);
            removeEventListener("pointercancel", lift, true);
            after = setTimeout(stop, 400);
        };

        // A finger's mouse events only: its mousedown can close the scrim before the click, and Enter on a sheet's
        // item is a click too. Keep the guard through mousedown so the click cannot act on an item under the lift.
        const eat = (each) => {
            if (fired && each.detail > 0) {
                each.preventDefault();
                each.stopPropagation();

                if (each.type === "click") {
                    stop();
                }
            }
        };

        // Android's own long press: no menu, and no text selection. The row's own text cannot be selected already,
        // but the sheet this press opens, rising under the finger, could be: Android would select the word under it
        // and raise its Copy bar over the sheet. So, while the finger is held, the page selects nothing.
        const quiet = (each) => each.preventDefault();
        const hold = (each) => each.preventDefault();

        const cancel = () => {
            // Some pens and touchscreens still send a click after a short drag.
            held.current = id;
            stop();
        };

        const stop = () => {
            unpress.current = null;
            clearTimeout(shows);
            clearTimeout(open);
            clearTimeout(after);
            setPressing(false);
            root.classList.remove("holding");
            removeEventListener("pointermove", move, true);
            removeEventListener("pointerup", lift, true);
            removeEventListener("pointercancel", lift, true);
            removeEventListener("pointerdown", cancel, true);
            removeEventListener("blur", cancel);
            removeEventListener("mousedown", eat, true);
            removeEventListener("click", eat, true);
            removeEventListener("contextmenu", quiet, true);
            removeEventListener("selectstart", hold, true);
        };

        unpress.current?.();
        unpress.current = stop;
        root.classList.add("holding");
        addEventListener("pointerdown", cancel, true);
        addEventListener("blur", cancel);
        addEventListener("pointermove", move, true);
        addEventListener("pointerup", lift, true);
        addEventListener("pointercancel", lift, true);
        addEventListener("mousedown", eat, true);
        addEventListener("click", eat, true);
        addEventListener("contextmenu", quiet, true);
        addEventListener("selectstart", hold, true);
    };

    // Ctrl+click (a Mac's right-click) still selects; Shift+right-click keeps the browser's own menu, though Shift+F10
    // (the Menu key, with no button down) opens ours, under the row. A long press already did its own.
    const menu = (event, id) => {
        // No button down (Chromium says -1), or Shift+F10 where a browser says 0: a key, not a pointer.
        const keyboard = event.button === -1 || (event.button === 0 && event.shiftKey);

        if ((event.shiftKey && !keyboard) || event.defaultPrevented) {
            return;
        }

        event.preventDefault();
        const session = sessions.find((each) => each.id === id);

        if (event.ctrlKey || !session || (session.archived && !canSteer())) {
            return;
        }

        const box = event.currentTarget.getBoundingClientRect();

        pressedIn = startSelect;
        store.set({
            sheet: {
                type: "session",
                id,
                at: keyboard
                    ? { x: Math.round(box.left + 24), y: Math.round(box.bottom) }
                    : { x: event.clientX, y: event.clientY },
            },
        });
    };

    /**
     * Ctrl/⌘+press on a row selects it (or, if it was selected, unselects it); dragging on does the same to every row
     * between it and the pointer. Once the pointer moves, the list scrolls along near its top or bottom edge. A finger
     * held on a row opens its actions instead.
     */
    const select = (event, id, setPressing) => {
        if (event.button !== 0 || !event.isPrimary) {
            return;
        }

        held.current = null;

        if (event.pointerType !== "mouse") {
            press(event, id, setPressing);

            return;
        }

        if (event.shiftKey) {
            // No text selection: the click extends the session selection instead.
            event.preventDefault();

            return;
        }

        if (!event.ctrlKey && !event.metaKey) {
            return;
        }

        event.preventDefault();
        held.current = id;
        const box = list.current;
        const root = document.documentElement;
        const before = picked.current;
        const adding = !before.has(id);

        anchor.current = id;
        let reached = null;

        const reach = (to) => {
            if (to === reached) {
                return;
            }

            reached = to;
            const next = new Set(before);

            for (const each of span(id, to)) {
                if (adding) {
                    next.add(each);
                } else {
                    next.delete(each);
                }
            }

            setSelected(next);
        };

        reach(id);
        const start = event.clientY;
        let y = start;

        // The row at the pointer's height, held inside the list so a drag past its sides or ends still counts.
        const under = () => {
            const rect = box.getBoundingClientRect();
            const row = document
                .elementFromPoint(
                    rect.left + box.clientWidth / 2,
                    Math.min(rect.bottom - 2, Math.max(rect.top + 2, y)),
                )
                ?.closest?.(".session-row[data-id]");

            if (!row || !box.contains(row)) {
                return;
            }

            const found = visible.current.find((each) => String(each) === row.dataset.id);

            if (found !== undefined) {
                reach(found);
            }
        };

        // No frame until the pointer moves: a press near an edge is not a drag.
        let frame = 0;

        const scroll = () => {
            const rect = box.getBoundingClientRect();
            const edge = 36;
            const past =
                y < rect.top + edge
                    ? y - rect.top - edge
                    : y > rect.bottom - edge
                      ? y - rect.bottom + edge
                      : 0;

            if (past !== 0) {
                box.scrollTop += Math.max(-24, Math.min(24, past / 2));
                under();
            }

            frame = requestAnimationFrame(scroll);
        };

        const move = (each) => {
            // The button came up where this page did not hear it, say in another window.
            if ((each.buttons & 1) === 0) {
                return stop();
            }

            y = each.clientY;

            if (frame === 0 && Math.abs(y - start) > 4) {
                frame = requestAnimationFrame(scroll);
            }

            under();
        };

        // No text selection meanwhile, on the rows or past them.
        const noText = (each) => each.preventDefault();

        const stop = () => {
            cancelAnimationFrame(frame);
            root.classList.remove("selecting");
            removeEventListener("pointermove", move);
            removeEventListener("pointerup", stop);
            removeEventListener("pointercancel", stop);
            removeEventListener("blur", stop);
            removeEventListener("selectstart", noText, true);
        };

        root.classList.add("selecting");
        getSelection()?.removeAllRanges();
        addEventListener("pointermove", move);
        addEventListener("pointerup", stop);
        addEventListener("pointercancel", stop);
        addEventListener("blur", stop);
        addEventListener("selectstart", noText, true);
    };

    const restoring =
        chosen.length > 0 && chosen.every((id) => tree.nodes.get(id)?.session.archived);
    const canPinChosen = chosen.every((id) => !tree.nodes.get(id)?.session.archived);

    const archiveChosen = () => {
        clearSelection();
        setArchived(chosen, !restoring);
    };

    const allPinned = chosen.length > 0 && chosen.every((id) => pinned.includes(id));

    const pinChosen = () => {
        for (const id of chosen) {
            if (isPinned(id) === allPinned) {
                togglePin(id);
            }
        }

        clearSelection();
    };

    const unreadChosen = chosen
        .map((id) => tree.nodes.get(id)?.session)
        .filter(
            (session) =>
                session &&
                !session.archived &&
                (isUnread(session.id) ||
                    finishedUnseen(session) ||
                    (collab() && sessionUnread(session))),
        );

    const markReadChosen = () => {
        clearSelection();
        markRead(unreadChosen);
    };

    // Esc lets go of the selection, unless something else takes it: a sheet, the launcher, a text field, or a menu.
    const selecting = selected.size > 0;

    // On a touch screen, so does back.
    useBack(tapping, clearSelection);

    useEffect(() => {
        if (!selecting) {
            return;
        }

        const onKey = (event) => {
            if (
                event.key !== "Escape" ||
                event.defaultPrevented ||
                store.state.sheet ||
                store.state.launcher
            ) {
                return;
            }

            // Taken: this Esc lets go of the selection, and closes nothing else.
            event.preventDefault();
            clearSelection();
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, [selecting]);

    const review = (id) => setAsking((now) => (now === id ? null : id));

    const answer = async (id, askId, allow) => {
        const ask = store.state.sessions.find((each) => each.id === id)?.approval;

        // The row answers the call it showed, never another: one answered elsewhere meanwhile is not answered for it.
        if (ask?.id !== askId) {
            notify(
                "info",
                "That call was answered elsewhere. Look at the next one before you answer it.",
            );

            return;
        }

        if (answered.has(ask.id)) {
            return;
        }

        const next = ask.count > 1 ? id : (askOrder.current.find((each) => each !== id) ?? null);
        const settle = (change) =>
            setAnswered((now) => {
                const copy = new Set(now);

                change(copy);

                return copy;
            });

        settle((copy) => copy.add(ask.id));

        if ((await attempt(() => actions.approve(ask.id, allow))) === undefined) {
            settle((copy) => copy.delete(ask.id));

            return;
        }

        notify("info", `${allow ? "Allowed" : "Denied"}: ${truncate(ask.subject, 60)}`);
        setMoved(id);
        setTimeout(() => setMoved((now) => (now === id ? null : now)), 2500);
        setAsking(next);
        setFocusReview(next ?? "list");
    };

    useEffect(() => {
        if (focusReview === null) {
            return;
        }

        const box = list.current;
        const target =
            focusReview === "list"
                ? box?.querySelector(".session-row[data-id] > button.session")
                : box?.querySelector(`[data-review="${focusReview}"]`);

        if (target) {
            target.focus();
            setFocusReview(null);

            return;
        }

        // Not drawn yet (the list has not heard of the answer): each draw looks again, and later the list takes the focus,
        // so it never stays on a button that went away.
        const timer = setTimeout(() => {
            (box?.querySelector(".session-row[data-id] > button.session") ?? box)?.focus();
            setFocusReview(null);
        }, FOCUS_WAIT_MS);

        return () => clearTimeout(timer);
    }, [focusReview, groups]);

    useEffect(() => {
        const pending = new Set(sessions.map((session) => session.approval?.id).filter(Boolean));

        setAnswered((now) =>
            [...now].every((id) => pending.has(id))
                ? now
                : new Set([...now].filter((id) => pending.has(id))),
        );

        if (
            asking !== null &&
            !sessions.some((session) => session.id === asking && session.approval)
        ) {
            setAsking(null);
        }
    }, [sessions]);

    const dismissOne = (id) => {
        const session = sessions.find((each) => each.id === id);

        if (session) {
            dismissFailures([session]);
        }
    };

    const dismissAll = (rows) => dismissFailures(rows.map((row) => row.session));

    const toggleFamily = (id, button = null) => {
        if (button) {
            const before = motionLevel() !== "reduced" && foldPositions(button, list.current);

            stopFold.current?.();
            foldAnchor.current = { button, id, top: button.getBoundingClientRect().top, before };
        }

        setExpandedFamilies((prev) => {
            const next = new Set(prev);

            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }

            return next;
        });
    };

    useLayoutEffect(() => {
        const anchor = foldAnchor.current;
        const box = list.current;

        foldAnchor.current = null;

        if (!anchor || !box) {
            return;
        }

        const button = anchor.button.isConnected
            ? anchor.button
            : [...box.querySelectorAll(`[data-family-toggle="${anchor.id}"]`)].find(
                  (each) => !each.closest('[data-key="linked-shortcuts"]'),
              );

        if (!button) {
            return;
        }

        box.scrollTop += button.getBoundingClientRect().top - anchor.top;

        if (anchor.before && motionLevel() !== "reduced") {
            const after = foldPositions(button, box);
            const easing = getComputedStyle(box).getPropertyValue("--ease-out");
            const animations = new Set();
            // data-motion includes system changes under Auto. Watch only while rows move.
            const motion = new MutationObserver(() => {
                if (motionLevel() === "reduced") {
                    stop();
                }
            });

            const stop = () => {
                motion.disconnect();
                stopFold.current = null;

                for (const animation of animations) {
                    animation.cancel();
                }

                animations.clear();
            };

            for (const [row, top] of after) {
                const from = anchor.before.get(row);
                const distance = (from ?? top) - top;

                if (from !== undefined && (Math.abs(distance) < 1 || Math.abs(distance) > 220)) {
                    continue;
                }

                // Leave room for the neighboring text to clear first.
                const animation =
                    from === undefined
                        ? row.animate({ opacity: [0, 1] }, { duration: 190, easing: "ease-in-out" })
                        : row.animate(
                              { translate: [`0 ${distance}px`, "0 0"] },
                              { duration: 240, easing },
                          );

                animations.add(animation);

                animation.onfinish = animation.oncancel = () => {
                    if (animations.delete(animation) && !animations.size) {
                        stop();
                    }
                };
            }

            if (animations.size) {
                motion.observe(document.documentElement, { attributeFilter: ["data-motion"] });
                stopFold.current = stop;

                return stop;
            }
        }
    }, [expandedFamilies, tab, query]);

    const toggleGroup = (key) => {
        const next = new Set(closed);

        if (isClosed(key)) {
            next.delete(key);
            next.add(`!${key}`);
        } else {
            next.add(key);
            next.delete(`!${key}`);
        }

        localStorage.setItem(CLOSED_KEY, JSON.stringify([...next]));
        setClosed(next);
    };

    // Priority's tab changes width with its count, so the marker is measured again when the count changes.
    const needCount = useMemo(
        () => needsYouCount(sessions),
        [sessions, unread, peekSeen, store.state.server],
    );
    const count = useMemo(() => sessions.filter((session) => !session.archived).length, [sessions]);
    const filters = sessionFilters();
    const filtersOn = filters.filter((filter) => filter.on);
    const steers = canSteer();
    // Made again only when extensions or this person's steering change.
    const extActions = useMemo(sessionActions, [extensionsRev, steers]);
    // The ones that also show as buttons on rows, the first few in the server's order of modules.
    const rowActions = useMemo(() => {
        const shown = extActions.filter((action) => action.row).slice(0, ROW_ACTIONS_MAX);

        return shown.length > 0 ? shown : NO_ACTIONS;
    }, [extActions]);
    // Rows' handlers that stay the same from draw to draw, so a row draws again only when what it shows changes. They
    // call this draw's `pick` and `select`, which see this draw's selection.
    const handlers = useRef(null);

    handlers.current = {
        pick,
        select,
        menu,
        review,
        answer,
        dismissOne,
        openLead,
        toggleFamily,
    };
    const [onPick] = useState(() => (event, id) => handlers.current.pick(event, id));
    const [onSelect] = useState(
        () => (event, id, setPressing) => handlers.current.select(event, id, setPressing),
    );
    const [onMenu] = useState(() => (event, id) => handlers.current.menu(event, id));
    const [onReview] = useState(() => (id) => handlers.current.review(id));
    const [onAnswer] = useState(
        () => (id, askId, allow) => handlers.current.answer(id, askId, allow),
    );
    const [onDismiss] = useState(() => (id) => handlers.current.dismissOne(id));
    const [onLead] = useState(() => (id) => handlers.current.openLead(id));
    const [onToggleFamily] = useState(
        () => (id, button) => handlers.current.toggleFamily(id, button),
    );
    // What every row reads of the store, read once here: rows read none of it themselves (`SessionRow`). Marks, seen
    // marks, and read times come through `isUnread`, `finishedUnseen`, and `sessionUnread`.
    const { me, moving } = store.state;
    const conversationId = markedOpen();
    const collabs = collab();

    // Rows as they were last drawn in each view, by session, with what each was drawn from. A row whose session and place
    // are as they were, in a view whose rows read all else as before (`shared`), is the same element again, which Preact
    // passes over: a search key, or the next frame's rows, then costs nothing for the hundreds of rows it keeps.
    const before = drawnRows.current;
    const shared = [
        tab,
        selected,
        minute,
        asking,
        answered,
        moved,
        steers,
        expandedFamilies,
        rowActions,
        ...ROW_KEYS.map((key) => store.state[key]),
    ];
    // The list's rows are not drawn while a search hides them, past the draw that hides them.
    const frozen = searching && wasSearching.current;

    // No closure of this draw holds the draw before's rows (`last` lives on the ref until the draw is done): each row
    // element keeps the tree it was first drawn in, whose handlers hold this draw's scope, and a scope that held the
    // rows before would keep every earlier tree, and the elements they had, for as long as the page stays.
    drawnRows.current = {
        base: frozen ? before.base : { shared, rows: new Map() },
        matches: searching ? { shared, rows: new Map() } : null,
        last: {
            base: rowsBefore(before, "base", shared),
            matches: rowsBefore(before, "matches", shared),
        },
    };
    useLayoutEffect(() => {
        drawnRows.current.last = null;
    });

    const rowOf = (
        { session },
        index,
        group,
        needle,
        view,
        depth = 0,
        crumb = "",
        branches = NO_BRANCHES,
    ) => {
        const node = tree.nodes.get(session.id);
        const kids = !explorer && !needle && node.children.length ? descendantCount(node) : null;
        const canExpand =
            expandConfig !== null &&
            expandConfig.canExpand(group) &&
            kids !== null &&
            kids > 0 &&
            hasInlineChildren(node, expandConfig);
        const familyExpanded = canExpand && expandedFamilies.has(session.id);
        const counts = attention.get(node);
        const trouble = (counts?.waiting ?? 0) + (counts?.failed ?? 0);
        const trail = (explorer || needle || group.key === "linked-shortcuts") && breadcrumb(node);
        const hit = hitOf(session, needle, home);
        // Two matches of one title in two folders: which is which.
        const project =
            needle &&
            !hit &&
            !crumb &&
            !group.key.startsWith("dir:") &&
            session.cwd &&
            repeated.has(session.title);
        const details = [
            explorer && session.archived && "Archived",
            (explorer || group.key === "linked-shortcuts") && pins.has(session.id) && "Pinned",
            explorer && needOf(session) === "ask" && "Waiting",
            trail ||
                (explorer && shortPath(session.cwd, home)) ||
                (project && nameOf(shortPath(session.cwd, home))),
        ]
            .filter(Boolean)
            .join(" · ");
        const expanded = asking === session.id && group.slot === "needs";
        const released = Boolean(worktreeReleasedOf(session));
        const place = {
            session,
            released,
            previewFolder: expanded && !details ? askFolder : "",
            kids,
            canExpand,
            familyExpanded,
            details,
            trouble,
            // Only the first nine show their number: a session moving up renumbers the rows it passes.
            number: numbers.get(session.id) < 9 ? numbers.get(session.id) : undefined,
            inTeam: team.has(session.id),
            slot: group.slot,
            depth,
            branchesKey: branches.length === 0 ? "" : branches.map((b) => (b ? "1" : "0")).join(""),
            crumb,
            hit,
            needle: searchMarks ? undefined : needle,
            folders: tab === "folders" && needle === "",
            rowDetails: prefs().sessionDetails === true,
        };
        // A part of the list that a view draws again on its own comes after `last` is let go: this draw's rows then.
        const { last } = drawnRows.current;
        const kept = (last ? last[view] : drawnRows.current[view].rows).get(session.id);

        if (kept && sameValues(kept.place, place)) {
            drawnRows.current[view].rows.set(session.id, kept);

            return kept.row;
        }

        const open = session.id === conversationId;
        const unseen = finishedUnseen(session);
        const row = html`<${MemoRow}
            key=${session.id}
            session=${session}
            kids=${kids}
            details=${details}
            trouble=${trouble}
            index=${index}
            number=${place.number}
            ago=${sessionAge(session, unseen)}
            hit=${place.hit}
            needle=${place.needle}
            selected=${selected.has(session.id)}
            folders=${place.folders}
            onPick=${onPick}
            onSelect=${onSelect}
            onMenu=${onMenu}
            open=${open}
            pinned=${isPinned(session.id)}
            marked=${isUnread(session.id)}
            unread=${collabs && !open && sessionUnread(session)}
            unseen=${unseen}
            moving=${moving[session.id] !== undefined}
            home=${home}
            meId=${me?.id}
            collabs=${collabs}
            steers=${steers}
            depth=${depth}
            branches=${branches}
            crumb=${crumb}
            minute=${expanded || session.limited !== undefined ? minute : undefined}
            extensionsRev=${extensionsRev}
            slot=${group.slot}
            team=${place.inTeam}
            need=${group.slot === "needs" ? needOf(session) : null}
            expanded=${expanded}
            previewFolder=${place.previewFolder}
            familyExpanded=${familyExpanded}
            onToggleFamily=${canExpand ? onToggleFamily : null}
            answering=${session.approval !== undefined && answered.has(session.approval.id)}
            glow=${moved === session.id && group.slot !== "needs"}
            ownCall=${
                session.approval !== undefined &&
                server?.approvalRule === "others" &&
                me?.role !== "owner" &&
                // Nobody known to have asked is not someone else: the server leaves that one to the owner.
                (session.approval.requestedBy === undefined ||
                    session.approval.requestedBy === me?.id)
            }
            onReview=${onReview}
            onAnswer=${onAnswer}
            onDismiss=${onDismiss}
            released=${released}
            rowDetails=${place.rowDetails}
            showTags=${place.rowDetails || Boolean(explorer)}
            rowActions=${rowActions}
        />`;

        drawnRows.current[view].rows.set(session.id, { place, row });

        return row;
    };

    /** A family's lead row, where Priority's group holds only some of its sessions. */
    const leadOf = (session) => {
        const node = tree.nodes.get(session.id);
        const counts = attention.get(node);

        return html`<${LeadRow}
            key=${"lead:" + session.id}
            session=${session}
            kids=${descendantCount(node)}
            trouble=${(counts?.waiting ?? 0) + (counts?.failed ?? 0)}
            onLead=${onLead}
        />`;
    };

    /**
     * The sections of one view (`base` or `matches`, for `needle`), with the rows its fill has drawn so far. The list's
     * own, while a search hides it, keeps its last ones (`Kept`).
     */
    const sectionsOf = (groups, needle, fill, view) => {
        let index = 0;

        return groups.map((group) => {
            const folded = isClosed(group.key);
            // Needs you does not fold: what waits there must show.
            const still = group.slot === "needs";
            const foldable = group.key !== "flat" && !still;
            const toggle = foldable ? () => toggleGroup(group.key) : undefined;
            const {
                rows,
                hidden,
                items: all,
            } = views.get(group) ?? groupView(group, asking, allNeeds);
            const first = index;
            const items = firstItems(all, Math.max(0, fill.rows - first));

            index += rows.length;
            const failedRows =
                group.slot === "needs"
                    ? group.rows.filter((row) => {
                          const need = needOf(row.session);

                          return (
                              need === "failed" ||
                              (need === "agents" &&
                                  steers &&
                                  (row.session.failedAgents ?? []).length > 0)
                          );
                      })
                    : [];
            const action =
                group.slot === "needs" && failedRows.length > 1
                    ? {
                          label: `Dismiss ${failedRows.length} failed`,
                          run: () => dismissAll(failedRows),
                      }
                    : group.slot === "ready"
                      ? {
                            label: "Mark all read",
                            run: () => markRead(group.rows.map((row) => row.session)),
                        }
                      : group.workspace && !needle
                        ? {
                              label: html`<${Icon} name="chevron" size=${13} />`,
                              title: `Show only ${group.workspace.name}`,
                              run: () => showWorkspace(group.workspace.id),
                          }
                        : undefined;
            // A folded group hides its rows' marks: say when one waits for you or its run failed.
            const trouble = folded
                ? group.hidden
                      .map((row) => sessionMark(row.session).shape)
                      .find((shape) => shape === "waiting" || shape === "failed")
                : undefined;

            const head =
                group.key !== "flat" || (!explorer && (needle || tab === "archived"))
                    ? html`<${foldable ? "button" : "div"}
                          class=${`group-head ${group.slot === "needs" ? "attn" : ""}`}
                          data-part="session-group-head"
                          onClick=${toggle}
                          aria-expanded=${foldable ? !folded : undefined}
                      >
                          <span class="group-name" data-part="session-group-name">
                              ${
                                  typeof group.label === "string"
                                      ? html`<b>${still && !steers ? "Needs attention" : group.label}</b>`
                                      : group.label
                              }
                          </span>
                          ${
                              trouble &&
                              html`<span
                                  class=${`group-trouble ${trouble}`}
                                  role="img"
                                  aria-label=${trouble === "waiting" ? "A session is waiting" : "A session failed"}
                                  title=${trouble === "waiting" ? "A session here is waiting" : "A session here failed"}
                              ></span>`
                          }
                          ${
                              // The same number as the list's head tells nothing, unless it stands for folded rows.
                              !group.workspace &&
                              (folded || group.total !== count) &&
                              html`<span class="group-count" data-part="session-group-count">
                                  ${group.total}
                              </span>`
                          }
                          ${
                              group.detail &&
                              !action &&
                              html`<span class="priority-detail">${group.detail}</span>`
                          }
                          ${foldable && html`<${Icon} name="down" size=${11} />`}
                      <//>`
                    : null;

            return html`<section
                class=${`session-group ${folded ? "closed" : ""} ${view === "base" && searching ? "kept" : ""}`}
                data-part="session-group"
                data-group=${group.slot}
                data-key=${group.key}
                key=${`${view}:${tab}:${group.key}`}
            >
                ${
                    action
                        ? html`<div class="group-bar" data-part="session-group-bar">
                            ${head}
                            <button
                                class="group-action"
                                data-part="session-group-action"
                                title=${action.title}
                                aria-label=${action.title}
                                onClick=${action.run}
                            >
                                ${action.label}
                            </button>
                        </div>`
                        : head
                }
                <div class="group-body" inert=${folded}>
                    <div>
                        ${items.map((item, at) =>
                            item.kind === "lead"
                                ? leadOf(item.session)
                                : item.kind === "more"
                                  ? html`<${MoreRow}
                                        key=${"more:" + (item.opener ?? item.lead.id)}
                                        lead=${item.lead}
                                        count=${item.count}
                                        filter=${item.filter}
                                        depth=${item.depth ?? 1}
                                        branches=${item.branches ?? null}
                                        scope=${item.scope}
                                        opener=${item.opener}
                                        label=${item.label}
                                        first=${item.first ?? null}
                                    />`
                                  : rowOf(
                                        item.row,
                                        first + at,
                                        group,
                                        needle,
                                        view,
                                        item.depth,
                                        item.crumb,
                                        item.branches ?? NO_BRANCHES,
                                    ),
                        )}
                        ${
                            (hidden > 0 ||
                                (group.slot === "needs" &&
                                    allNeeds &&
                                    groupView(group, asking, false).hidden > 0)) &&
                            html`<button
                                class="more-needs"
                                data-part="session-more"
                                onClick=${() => setAllNeeds(hidden > 0)}
                            >
                                ${hidden > 0 ? `Show ${hidden} more` : "Show fewer"}
                            </button>`
                        }
                    </div>
                </div>
            </section>`;
        });
    };

    const baseSections = () =>
        frozen || !base ? null : sectionsOf(base.groups, "", fills.current.base, "base");

    wasSearching.current = searching;

    const scopeTitle =
        explorer?.scope === "all"
            ? "Find any session"
            : explorer?.scope === "work"
              ? "Pinned & working"
              : explorer?.scope === "attention"
                ? "Needs attention"
                : (tree.nodes.get(Number(explorer?.scope))?.session.title ?? "Linked sessions");

    const turnPage = (next) => {
        if (next < 0 || next > last) {
            return;
        }

        switchList(next === page ? "filter" : next < page ? "left" : "right");
        explorer.page = next;
        explorer.focus = null;
        explorer.scroll = 0;
        list.current.scrollTop = 0;
        setPage(next);
    };

    const firstSession =
        sessionsLoaded &&
        !sessions.length &&
        !workspace &&
        !explorer &&
        !searching &&
        !archived &&
        kept === null &&
        canStart;
    const startSession = () =>
        workspace
            ? startInWorkspace(workspace, ".new-button", true)
            : openSheet({ type: "cwd", mode: "new", fromList: true });
    // Key the search hint separately. Even a 1ms transition from its wider type can wrap
    // the shortcuts for a frame and move the scroll anchor as the list comes back.
    const indexLabel = searching
        ? html`Filter sessions by these words <small class="muted">
              Titles, folders and more · Not messages
          </small>`
        : "All sessions";
    const routeButton = (scope, label, icon, query = "") => html`<button
        class="family-index-link"
        data-family-open=${scope}
        onClick=${(event) => openFamily(scope, query, event.currentTarget)}
    >
        <${Icon} name=${icon} size=${15} />
        <span>${label}</span>
        <${Icon} name="chevron" size=${14} />
    </button>`;

    // The list's parts, in the order the app draws them: a person's own view (`views.js`) can use each one in its place.
    const header = () => html`
        ${
            explorer
                ? html`<header class="family-head">
            <button
                class="button"
                aria-label="Back from session index"
                onClick=${() => (routeUnder() ? goBack() : navigate(null, { replace: true }))}
            >
                <${Icon} name="back" size=${16} /> Back
            </button>
            <p>${Number(explorer.scope) ? "Linked sessions" : "Session index"}</p>
            <h1 class="family-heading" tabindex="-1">${scopeTitle}</h1>
        </header>`
                : html`<div class="sessions-head">
            ${
                grouped
                    ? html`<${WorkspaceTitle}>
                          <${SessionCount}
                              count=${sessionsLoaded ? count : undefined}
                              firstSession=${true}
                          />
                      <//>`
                    : html`<span class="sessions-summary">
                <span class="sessions-name" data-part="session-list-title">Sessions</span>
                <${SessionCount}
                    count=${sessionsLoaded ? count : undefined}
                    firstSession=${firstSession}
                />
            </span>`
            }
            ${
                canStart &&
                !firstSession &&
                html`<button
                    class="new-button"
                    aria-label="New session"
                    title=${`New session${keyHint("core:new-session")}`}
                    onClick=${startSession}
                >
                    <${Icon} name="plus" size=${14} />
                    <span>New</span>
                </button>`
            }
        </div>`
        }
    `;
    const search = () => html`
        <label class=${`search ${query ? "filled" : ""}`} data-part="session-search">
            <${Icon} name="search" size=${14} />
            <input
                data-family-open="search"
                placeholder=${explorer && Number(explorer.scope) ? "Search this family" : workspace ? "Search all sessions" : "Search titles or folders"}
                title="Search titles, folders, models and other session details, not messages"
                aria-label=${explorer && Number(explorer.scope) ? "Search this family" : "Search sessions"}
                value=${query}
                onInput=${(event) => setQuery(event.currentTarget.value)}
                onKeyDown=${(event) => {
                    if (event.isComposing) {
                        return;
                    }

                    if (event.key === "ArrowDown") {
                        const first = list.current?.querySelector(VISIBLE_SESSION);

                        if (first) {
                            event.preventDefault();
                            first.focus();
                        }

                        return;
                    }

                    if (event.key === "Enter") {
                        event.preventDefault();
                        const first = list.current?.querySelector(VISIBLE_SESSION);

                        if (explorer) {
                            first?.focus();
                        } else if (searching && first) {
                            first.click();
                        } else {
                            first?.focus();
                        }

                        return;
                    }

                    if (event.key !== "Escape" || query === "") {
                        return;
                    }

                    // Taken: this Esc clears the search, not the selection.
                    event.preventDefault();
                    setQuery("");
                }}
            />
            ${
                query
                    ? html`<button
                        class="search-clear"
                        aria-label="Clear"
                        onClick=${() => setQuery("")}
                    >
                        <${Icon} name="close" size=${13} />
                    </button>`
                    : html`<span
                            class="search-keys"
                            title="Launcher"
                            aria-hidden="true"
                            onClick=${(event) => {
                                event.preventDefault();
                                store.set({ launcher: true, drawer: false });
                            }}
                        >
                            ${APPLE ? "⌘K" : "Ctrl K"}
                        </span>
                        <button
                            class="search-launcher"
                            title="Launcher"
                            aria-label="Open the launcher"
                            onClick=${(event) => {
                                event.preventDefault();
                                store.set({ launcher: true, drawer: false });
                            }}
                        >
                            <${Icon}
                                path="M5 5h.01M12 5h.01M19 5h.01M5 12h.01M12 12h.01M19 12h.01M5 19h.01M12 19h.01M19 19h.01"
                                size=${18}
                                stroke=${3.5}
                            />
                        </button>`
            }
            ${filters.map(
                (filter) => html`<button
                    key=${filter.key}
                    class=${`search-filter badge-host ${filter.on ? "on" : ""}`}
                    data-part="session-filter"
                    data-state=${filter.on ? "on" : "off"}
                    title=${[filter.title, filter.badge].filter(Boolean).join(", ")}
                    aria-label=${[filter.title, filter.badge, filter.on ? "on" : ""].filter(Boolean).join(", ")}
                    onClick=${(event) => {
                        event.preventDefault();
                        filter.run();
                    }}
                >
                    <${Icon} path=${filter.iconPath} size=${14} />
                    ${filter.badge !== "" && html`<span class="badge">${filter.badge}</span>`}
                </button>`,
            )}
        </label>
    `;
    const tabBar = () => html`
        ${
            explorer
                ? html`<div class="family-filters">
            <select aria-label="Filter sessions" value=${filter} onChange=${(e) => {
                explorer.filter = e.currentTarget.value;
                setFilter(explorer.filter);
                turnPage(0);
            }}>
                ${[
                    ["all", "Not archived"],
                    ["attention", "Needs attention"],
                    ["working", "Working"],
                    ["pinned", "Pinned"],
                    ["archived", "Archived"],
                ].map(([value, label]) => html`<option value=${value}>${label}</option>`)}
            </select>
            <select aria-label="Order sessions" value=${sort} onChange=${(e) => {
                explorer.sort = e.currentTarget.value;
                setSort(explorer.sort);
                turnPage(0);
            }}>
                ${
                    explorer.scope === "attention" &&
                    html`<option value="priority">Priority order</option>`
                }
                <option value="new">Newest first</option><option value="old">Oldest first</option>
            </select>
        </div>
        <div class="family-range" role="status">
            ${
                shown.length
                    ? at * PAGE_SIZE +
                      1 +
                      "–" +
                      Math.min(shown.length, (at + 1) * PAGE_SIZE) +
                      " of " +
                      shown.length.toLocaleString()
                    : "0 results"
            }
        </div>`
                : html`<div
            class="session-tabs"
            data-part="session-tabs"
            role="tablist"
            aria-label="Session views"
            onKeyDown=${moveFocus}
            ref=${tabs}
        >
            ${tabList
                .map(([key, own, icon]) => [
                    key,
                    key === "folders" && byWorkspace ? "Workspaces" : own,
                    icon,
                ])
                .map(
                    ([key, label, icon]) => html`<button
                    key=${key}
                    role="tab"
                    data-part="session-tab"
                    data-tab=${key}
                    aria-selected=${tab === key}
                    aria-label=${
                        key === "priority" && needCount > 0
                            ? `Priority, ${needCount} ${needCount === 1 ? "needs" : "need"} ${steers ? "you" : "attention"}`
                            : label
                    }
                    title=${key === "priority" && needCount > 0 ? `${label} (${needCount})` : label}
                    class=${tab === key ? "on" : ""}
                    onClick=${() => setTab(key)}
                >
                    <${Icon} name=${icon} size=${14} />
                    ${key !== "archived" && html`<span class="tab-label">${label}</span>`}
                    ${
                        key === "priority" &&
                        needCount > 0 &&
                        html`<span
                            class="tab-count"
                            data-part="session-tab-count"
                            data-short=${needCount > 99 ? "99+" : undefined}
                            aria-hidden="true"
                        >
                            <span>${needCount}</span>
                        </span>`
                    }
                </button>`,
                )}
            <${TabMarker} tabs=${tabs} at=${`${tab}:${needCount}:${tabList.length}:${byWorkspace}`} />
        </div>`
        }
        ${
            filtersOn.length > 0 &&
            html`<div class="filter-note" data-part="session-filter-note" role="status">
                <span>Filtered by</span>
                ${filtersOn.map(
                    (filter) => html`<button
                        key=${filter.key}
                        class="filter-note-item"
                        title=${`Change or clear: ${filter.title}`}
                        aria-label=${`Filtered by ${filter.title}. Change or clear it`}
                        onClick=${() => filter.run()}
                    >
                        <b>${filter.title}</b>
                        <span class="filter-note-change">Change</span>
                    </button>`,
                )}
            </div>`
        }
    `;
    const rowsOf = () => html`
        <div
            class="session-items"
            ref=${list}
            tabindex="-1"
            onAnimationEnd=${(event) => {
                if (event.currentTarget === event.target) {
                    delete event.currentTarget.dataset.switch;
                }
            }}
            onKeyDown=${moveFocus}
            onScroll=${(event) => {
                if (explorer) {
                    explorer.scroll = event.currentTarget.scrollTop;
                } else {
                    scroll[scrollKey] = event.currentTarget.scrollTop;
                }
            }}
            onFocusIn=${(event) => {
                if (explorer && event.target.closest(".session-row")) {
                    explorer.focus = Number(event.target.closest(".session-row").dataset.id);
                }
            }}
        >
            ${!sessionsLoaded && html`<${LoadingSessions} />`}
            ${sessionsLoaded && only && !archived && html`<${NeedsElsewhere} needs=${needOf} />`}
            ${
                sessionsLoaded &&
                !explorer &&
                (searching ||
                    (tab === "recent" && !grouped && tree.roots.length < sessions.length)) &&
                html`<div
                    key=${searching ? "filter" : "shortcuts"}
                    class=${`family-routes ${searching ? "" : "index-shortcuts"}`}
                >
                ${routeButton("all", indexLabel, "search", query)}
                ${!searching && base.needs > 0 && routeButton("attention", "Needs you · " + base.needs, "shield")}
                ${!searching && base.work > 0 && routeButton("work", "Pinned & working · " + base.work, "pin")}
            </div>`
            }
            ${
                sessionsLoaded &&
                shown.length === 0 &&
                html`<div class=${`sessions-empty ${firstSession ? "first-session" : ""}`}>
                    ${firstSession && html`<strong>No sessions yet</strong>`}
                    <p>
                        ${
                            explorer
                                ? "No sessions match this view."
                                : searching
                                  ? "No matching sessions. Try a title or folder."
                                  : kept !== null
                                    ? "No sessions match the filters."
                                    : archived
                                      ? "No archived sessions."
                                      : firstSession
                                        ? "Choose a folder, then tell Pi what you want to do."
                                        : "No sessions yet."
                        }${explorer && searching && " Message text isn’t searched."}
                    </p>
                    ${
                        searching &&
                        (explorer || !store.state.family) &&
                        html`<p>Use a session’s Menu → Find for messages or pins.</p>`
                    }
                    ${
                        searching &&
                        canFind &&
                        html`<button
                            class="button"
                            title="Search the open session’s messages for these words"
                            onClick=${() => openSheet({ type: "find", query })}
                        >
                            Find in this session
                        </button>`
                    }
                    ${
                        !explorer &&
                        kept === null &&
                        !archived &&
                        !needle &&
                        canStart &&
                        html`<button
                            type="button"
                            class="button primary"
                            onClick=${startSession}
                        >
                            <${Icon} name="plus" size=${15} /> New session
                        </button>`
                    }
                </div>`
            }
            ${
                sessionsLoaded &&
                !explorer &&
                tab === "priority" &&
                needle === "" &&
                shown.length > 0 &&
                !groups.some((group) => group.slot === "needs") &&
                html`<div class="priority-clear" data-part="session-clear">
                    <${Icon} name="check" size=${13} />
                    <span>${steers ? "Nothing needs you" : "Nothing needs attention"}</span>
                </div>`
            }
            ${searching && shown.length > 0 && sectionsOf(groups, needle, fills.current.matches, "matches")}
            <${Kept} hidden=${searching}>${baseSections()}<//>
        </div>
        ${
            explorer &&
            last > 0 &&
            html`<footer class="family-pager">
            <span>Page ${at + 1} of ${last + 1}</span>
            <button
                class="button"
                aria-label="Previous page"
                aria-disabled=${at === 0}
                onClick=${() => turnPage(at - 1)}
            >
                <${Icon} name="back" size=${16} />
            </button>
            <button
                class="button"
                aria-label="Next page"
                aria-disabled=${at === last}
                onClick=${() => turnPage(at + 1)}
            >
                <${Icon} name="chevron" size=${16} />
            </button>
        </footer>`
        }
        ${
            chosen.length > 0 &&
            html`<div class="select-bar" role="group" aria-label="Selected sessions">
                <span class="select-count">
                    <b>${chosen.length}</b>
                    <span class="select-word"> selected</span>
                </span>
                ${
                    canSteer() &&
                    html`<button class="button" onClick=${archiveChosen}>
                        ${restoring ? "Unarchive" : "Archive"}
                    </button>`
                }
                ${
                    canPinChosen &&
                    html`<button class="button" onClick=${pinChosen}>
                        ${allPinned ? "Unpin" : "Pin"}
                    </button>`
                }
                ${
                    unreadChosen.length > 0 &&
                    html`<button class="button" onClick=${markReadChosen}>Mark read</button>`
                }
                ${extActions.map(
                    (action) => html`<button
                        key=${action.key}
                        class="button"
                        title=${`${action.title} (${action.module})`}
                        onClick=${() => {
                            clearSelection();
                            action.run(chosen);
                        }}
                    >
                        ${action.label}
                    </button>`,
                )}
                <button
                    class="select-clear"
                    title="Clear the selection (Esc)"
                    aria-label="Clear the selection"
                    onClick=${clearSelection}
                >
                    <${Icon} name="close" size=${14} />
                </button>
            </div>`
        }
    `;
    const all = () => html`${header()}${search()}${tabBar()}${rowsOf()}`;

    const listed = (id) => store.state.sessions.find((session) => session.id === id);
    // The index is the way to every session, whatever draws the list: it stays the app's own.
    const body = explorer
        ? all()
        : renderView(
              "sessions",
              all,
              () => ({
                  model: {
                      sessions: viewSessions(),
                      activeId: conversationId,
                      loaded: sessionsLoaded,
                      location,
                      query,
                  },
                  actions: {
                      open: (id) => listed(id) && navigate(id),
                      openMenu: (id) => openRowMenu(id, startSelect),
                      search: (text) => setQuery(String(text ?? "").slice(0, 200)),
                      ...(canStart ? { newSession: startSession } : {}),
                  },
                  parts: { Header: header, Search: search, Tabs: tabBar, List: rowsOf },
              }),
              (node) => html`<div class="sessions-view" data-part="sessions-view">${node}</div>`,
          );

    return html`<div
        class=${`sessions ${explorer ? "family-explorer" : ""} ${compact ? "compact" : ""} ${explorer || grouped ? "" : "one-row"} ${tapping ? "tap-selecting" : ""}`}
        data-part="session-list"
        inert=${inert}
    >
        ${body}
    </div>`;
}

/**
 * The store's keys the session list reads as it draws, itself and through what it calls: `prefs()` (`appearance`),
 * `canSteer()`, `scoped()`, and `collab()` (`me`, `server`), `isPinned` and `workspaceOrder` (`pinned`), `isUnread`
 * (`unread`), `sessionUnread` (`conversationId`, `chatRead`, `chatReads`, `me`), the session marked open (`over`, by
 * `openId`), `finishedUnseen` and `sessionMark`
 * (`peekSeen`, and `server` for when this browser started), and extensions' chips, words, filters, and actions
 * (`extensionsRev`). The sheet and the launcher it reads only as keys are pressed.
 */
const LIST_KEYS = [
    "sessions",
    "sessionsLoaded",
    "server",
    "me",
    "pinned",
    "unread",
    "moving",
    "conversationId",
    "over",
    "chatRead",
    "chatReads",
    "peekSeen",
    "appearance",
    "extensionsRev",
    "family",
    "workspace",
    "workspaces",
];

const DrawnSessionList = drawnFor(LIST_KEYS, AllSessions);
const viewReleasedId = (state = store.state) =>
    state.view.conversation?.worktreeReleased ? state.view.conversation.id : null;

/**
 * Drawn again only when what it reads changes (`LIST_KEYS`) or the open conversation's released-worktree state changes
 * in `view`: not as an answer streams, nor for the chat, people, or the connection. Back to the list and each reconnect
 * change little of it.
 */
export const SessionList = (props) =>
    DrawnSessionList({ ...props, viewReleasedId: viewReleasedId() });
SessionList.displayName = AllSessions.name;

/**
 * Subagents across the sessions, by state, as the rail counts them: archived sessions only while a subagent works
 * there, as the subagents board shows them.
 */
export function subagentTotals(sessions = store.state.sessions) {
    const totals = { working: 0, waiting: 0, failed: 0, stopped: 0, done: 0, dealt: 0 };

    for (const session of sessions) {
        const counts = session.subagents;

        if (!counts || (session.archived && !counts.working && !counts.waiting)) {
            continue;
        }

        for (const state of Object.keys(totals)) {
            totals[state] += counts[state] ?? 0;
        }
    }

    return totals;
}

export function workState(session) {
    const { shape } = sessionMark(session);

    if (shape === "waiting" || shape === "limited") {
        return "waiting";
    }

    if (shape === "working" || session.background > (session.backgroundQueued ?? 0)) {
        return "working";
    }

    return session.background > 0 ? "waiting" : null;
}

export function workCounts(sessions = store.state.sessions) {
    const counts = { working: 0, waiting: 0 };

    for (const session of sessions) {
        const state = session.archived ? null : workState(session);

        if (state) {
            counts[state]++;
        }
    }

    return counts;
}

export const workWords = ({ working, waiting }) =>
    [working && `${working} working`, waiting && `${waiting} waiting`].filter(Boolean).join(" · ");

/** Open a board in the conversation's place (`"subagents"` or `"running"`), or close it when it already shows. */
export const toggleBoard = (which = "subagents") =>
    store.set((state) =>
        state.board === which
            ? { board: false, boardAgents: null }
            : { board: which, boardAgents: null, drawer: false, page: null, sheet: null },
    );

// The second letter in lower case, in the sans face, so that "IO" does not read as 10.
function tileMark(title) {
    const [first = "?", second = ""] = initials(title);

    return first + second.toLowerCase();
}

/** The folded sidebar's sessions, numbered like Waybar's workspaces. */
function RailTiles() {
    const conversationId = markedOpen();
    const items = useRef(null);
    const order = workspaceOrder();
    // The tiles are as tall as each other: the open session's place in the order says where its marker goes.
    const at = order.findIndex((session) => session.id === conversationId);
    const indicator = useSlide(items, ".ws.active", "y", at);
    const more = useScrollMore();
    // One ref for both: the marker's slide reads the element, and the fades follow its scrolling.
    const [ref] = useState(() => (element) => {
        items.current = element;
        more(element);
    });
    const [hidden, setHidden] = useState({ up: 0, down: 0 });
    const [count] = useState(() => () => {
        const box = items.current?.getBoundingClientRect();
        let up = 0;
        let down = 0;

        for (const tile of items.current?.querySelectorAll(".ws") ?? []) {
            const rect = tile.getBoundingClientRect();

            if (rect.top < box.top - 1) {
                up++;
            } else if (rect.bottom > box.bottom + 1) {
                down++;
            }
        }

        setHidden((was) => (was.up === up && was.down === down ? was : { up, down }));
    });

    useLayoutEffect(() => {
        const box = items.current;
        const sizes = new ResizeObserver(() => {
            // The counters cover the edges. Keep the selected number between them on short rails.
            const tile = box.querySelector(".ws.active");

            if (tile && box.scrollHeight > box.clientHeight) {
                const top = tile.offsetTop - box.scrollTop;

                if (top < 21 || top + tile.offsetHeight > box.clientHeight - 21) {
                    box.scrollTop = tile.offsetTop - (box.clientHeight - tile.offsetHeight) / 2;
                }
            }

            count();
        });

        sizes.observe(box);
        box.addEventListener("scroll", count, { passive: true });

        return () => {
            sizes.disconnect();
            box.removeEventListener("scroll", count);
        };
    }, [at]);

    useEffect(count, [order.length]);

    const scroll = (dir) =>
        items.current?.scrollBy({
            top: dir * Math.max(36, items.current.clientHeight - 72),
            behavior: motionLevel() === "reduced" ? "auto" : "smooth",
        });

    const counter = (dir, n) => {
        const where = dir < 0 ? "above" : "below";
        const label = `${n} more ${n === 1 ? "session" : "sessions"} ${where}`;

        return html`<button
            type="button"
            class=${`rail-more ${where}`}
            tabindex="-1"
            title=${label}
            aria-label=${label}
            onClick=${() => scroll(dir)}
        >
            +${n}
        </button>`;
    };

    return html`<div class="rail-tiles" style=${`--tiles:${order.length}`}>
        <div class="rail-items" ref=${ref}>
            <${Slide} box=${indicator} />
            ${order.map((session, index) => {
                const title = session.title ?? "New session";
                const state = session.waiting
                    ? ", waiting"
                    : session.busy
                      ? ", working"
                      : session.failed
                        ? ", failed"
                        : session.background > 0
                          ? ", running commands in the background"
                          : "";

                return html`<button
                    key=${session.id}
                    class=${`ws ${session.id === conversationId ? "active" : ""} ${session.busy ? "busy" : ""} ${session.waiting ? "waiting" : ""} ${session.failed ? "failed" : ""} ${session.background > 0 ? "has-background" : ""}`}
                    style=${`--i:${index}`}
                    title=${`${title}${session.failed ? " (failed)" : ""}${index < 9 ? ` (Alt+${index + 1})` : ""}`}
                    aria-label=${`${title}${state}`}
                    aria-current=${session.id === conversationId ? "page" : undefined}
                    onClick=${() => navigate(session.id)}
                >
                    ${index < 9 ? index + 1 : html`<span class="ws-mark">${tileMark(title)}</span>`}
                    ${
                        session.failed &&
                        html`<${Icon} class="ws-failed" name="close" size=${9} stroke=${2.4} />`
                    }
                    ${
                        ((collab() && sessionUnread(session)) || isUnread(session.id)) &&
                        session.id !== conversationId &&
                        html`<span class="unread-dot"></span>`
                    }
                </button>`;
            })}
        </div>
        ${hidden.up > 0 && counter(-1, hidden.up)}
        ${hidden.down > 0 && counter(1, hidden.down)}
    </div>`;
}

/** The edge follows the selected destination, not the pinned shortcuts in their own scroller. */
function RailEdge({ rail, mobile, at }) {
    const box = useSlide(rail, "[data-nav].on", mobile ? "x" : "y", at);

    if (!box) {
        return null;
    }

    return html`<span
        class=${`rail-edge ${box.instant ? "instant" : ""}`}
        aria-hidden="true"
        style=${`--center:${box.at + box.size / 2}px;--place-length:${box.size}px`}
    ></span>`;
}

// The app's own items of the rail's slot (`slots.js`), in the desktop rail and the phone's bottom bar: a person can move
// them, and hide all but Sessions, which says what needs them, and Account, the way to Appearance. The pins are in
// `rail-pins.js`. `Rail` draws each one (`place`), as they share its counts and what is open.
for (const [id, label, order, more] of [
    ["sessions", "Sessions", 100, { required: true }],
    ["new", "New session", 150, { note: "When the sidebar is folded" }],
    ["tiles", "Numbered sessions", 160, { note: "When the sidebar is folded" }],
    ["activity", "Activity", 200],
    ["assistant", "Assistant", 300, { available: () => assistantEnabled() }],
    ["tools", "Tools", 400],
    ["account", "Account", 1000, { fixed: true }],
]) {
    defineItem("rail", {
        id: `core:${id}`,
        label,
        order,
        ...more,
        render: ({ place }) => place?.(id),
    });
}

/** What waits for this person, and Account: the ways that stay when a person's own view draws the navigation. */
export function EssentialNav({ floating = false }) {
    const needs = needsYouCount();
    const { me, users, sheet } = store.state;
    const label = `${needs} ${needs === 1 ? "session needs" : "sessions need"} ${canSteer() ? "you" : "attention"}`;

    return html`<div class=${`essential-nav ${floating ? "floating" : ""}`} data-part="essential-nav">
        ${
            needs > 0 &&
            html`<button
                type="button"
                class="icon-button badge-host"
                data-nav="attention"
                title=${label}
                aria-label=${label}
                onClick=${(event) => openFamily("attention", "", event.currentTarget)}
            >
                <${Icon} name="shield" size=${18} />
                <span class="badge warn">${needs}</span>
            </button>`
        }
        <button
            type="button"
            class="icon-button"
            data-nav="account"
            title="Account"
            aria-label="Account"
            aria-expanded=${sheet?.type === "account"}
            onClick=${() => toggleNavigation({ type: "account" })}
        >
            ${
                me
                    ? html`<${Avatar}
                          person=${users.find((each) => each.id === me.id) ?? me}
                          size=${20}
                      />`
                    : html`<${Icon} name="users" size=${19} />`
            }
        </button>
    </div>`;
}

/** Where the drawer has the list: what draws the workspace, or Home, leaves it out. */
export const toggleSessions = () => store.set((state) => ({ drawer: !state.drawer }));

/**
 * The rail, and a phone's bottom bar. In a person's own workspace that stacks its parts, it lies across (`across`).
 */
function Rail({ folded = false, mobile = false }) {
    const { sessions, board, me, sheet, page, extPanel, pip, pipOpen, unread, peekSeen, server } =
        store.state;
    const canStart = canSteer() && !scoped();
    const { work, agents } = useMemo(
        () => ({ work: workCounts(sessions), agents: subagentTotals(sessions) }),
        [sessions],
    );
    const needs = useMemo(() => needsYouCount(sessions), [sessions, unread, peekSeen, server]);
    const role = me?.role === "owner" ? "owner" : me?.role === "viewer" ? "view only" : "guest";
    const more = useScrollMore();
    const rail = useRef(null);
    const track = useMemo(
        () => (element) => {
            rail.current = element;
            more(element);
        },
        [more],
    );
    const root = useRef(null);
    const assistantHold = useTouchHoldToTalk({ onBeforeStart: closeSheet });
    const showAssistant = (mobile || TOUCH_WIDE.matches) && assistantEnabled();
    // The rail of a phone unfolded has the bottom bar's places, and gives the rest of its height to the widgets.
    const slim = !mobile && innerWidth < 960;
    const home = store.state.conversationId === null;
    const atHome = home && !board && !page && !store.state.family;
    // Where the list opens over the conversation, the home screen is the list.
    const listShown = LIST_OVER.matches ? store.state.drawer || home : !folded;

    if (
        !sheet ||
        sheet.navigationRoot ||
        (!sheet.section && ["activity", "tools", "account", "menu", "places"].includes(sheet.type))
    ) {
        root.current = sheet?.type ?? null;
    }

    const boardPinned = !mobile && Boolean(board) && isRailPinned(`core:${board}`);
    const [across, setAcross] = useState(false);
    const flat = mobile || across;

    useLayoutEffect(() => {
        const parent = rail.current.parentElement;

        setAcross(
            !mobile &&
                !rail.current.closest(".sidebar") &&
                getComputedStyle(parent).flexDirection.startsWith("column"),
        );
    });
    const openPins = !mobile && (sheet || page || extPanel) ? resolvedRailPins() : [];
    const extPinnedOpen = openPins.some((item) => item.id.startsWith("ext:") && item.open);
    const sheetPinned =
        sheet && openPins.some((item) => item.id === `core:${sheet.type}` && item.open);
    const active = sheetPinned
        ? null
        : ["activity", "tools", "account"].includes(root.current)
          ? root.current
          : board
            ? boardPinned
                ? null
                : "activity"
            : page || extPanel
              ? extPinnedOpen
                  ? null
                  : "tools"
              : "sessions";

    const select = (id) => {
        if (id === "sessions") {
            if (sheet) {
                closeSheet();
            }

            if (!sheet && !drawn("sessions") && (!mobile || atHome)) {
                toggleSessions();
            } else if (mobile) {
                toSessions();
            } else if (store.state.family && !sheet && !board && !page) {
                toSessions();
            } else if (sheet || board || page) {
                store.set({ board: false, boardAgents: null, page: null });

                if (!listShown) {
                    toggleList();
                }
            } else if (!LIST_OVER.matches || !home) {
                toggleList();
            }
        } else {
            toggleNavigation({ type: id });
        }
    };

    const place = (id, label, icon, { title = label, description, count, alert, news } = {}) => {
        const current = id === active;
        const expanded =
            id === "sessions"
                ? mobile
                    ? undefined
                    : listShown
                : Boolean(sheet && root.current === id);

        return html`<button
            class=${`rail-button rail-place rail-${id} ${current ? "on" : ""}`}
            data-nav=${id}
            data-part="rail-button"
            data-state=${railState(id === "sessions" ? (mobile ? current : listShown) : current, id !== "sessions" && Boolean(count || news))}
            aria-current=${current ? "page" : undefined}
            aria-expanded=${expanded}
            aria-label=${description ?? label}
            title=${title}
            onClick=${() => select(id)}
        >
            ${icon}
            <span class="rail-label">${label}</span>
            ${
                count > 0 &&
                (id === "sessions"
                    ? html`<span class="rail-count attn" data-part="rail-needs">${count}</span>`
                    : html`<span class="rail-count">${count}</span>`)
            }
            ${alert && html`<span class="rail-trouble" aria-hidden="true"></span>`}
            ${news && html`<span class="rail-news" aria-hidden="true"></span>`}
        </button>`;
    };

    // Its own buttons, by the ids of the slot's items (above): what each shows needs what is worked out here once.
    const places = {
        sessions: () =>
            place("sessions", "Sessions", html`<${Icon} name="chat" size=${19} />`, {
                title: mobile ? "Sessions" : `Sessions${keyHint("core:sidebar")}`,
                description: needs
                    ? `Sessions, ${needs} ${needs === 1 ? "needs" : "need"} ${canSteer() ? "you" : "attention"}`
                    : "Sessions",
                count: needs,
            }),
        new: () =>
            folded &&
            !slim &&
            canStart &&
            html`<button
                class="rail-button rail-new"
                data-part="rail-button"
                title=${`New session${keyHint("core:new-session")}`}
                aria-label="New session"
                onClick=${() => openSheet({ type: "cwd", mode: "new" })}
            >
                <${Icon} name="plus" size=${19} />
            </button>`,
        tiles: () => folded && !slim && !across && html`<${RailTiles} />`,
        activity: () =>
            place("activity", "Activity", html`<${Icon} name="pulse" size=${19} />`, {
                count: work.working + work.waiting,
                alert: failing(agents) > 0 || agents.waiting > 0,
                description: [
                    "Activity",
                    work.working &&
                        `${work.working} ${work.working === 1 ? "session" : "sessions"} working`,
                    work.waiting && `${work.waiting} waiting`,
                    failing(agents) > 0 &&
                        `${failing(agents)} failed ${failing(agents) === 1 ? "subagent" : "subagents"}`,
                ]
                    .filter(Boolean)
                    .join(", "),
            }),
        assistant: () =>
            showAssistant &&
            html`<button
                type="button"
                class="rail-button rail-place rail-assistant"
                data-part="rail-button"
                data-assistant-trigger="rail"
                title="Assistant"
                aria-label="Assistant: tap to open, hold to talk"
                onPointerDown=${assistantHold.onPointerDown}
                onClick=${openAssistant}
            >
                <${Icon} name="mic" size=${19} />
                <span class="rail-label">Assistant</span>
            </button>`,
        tools: () =>
            place("tools", "Tools", html`<${Icon} name="grid" size=${19} />`, {
                news: server?.pip && (pip?.busy || (!pipOpen && pipUnread())),
            }),
        account: () =>
            place(
                "account",
                "Account",
                me
                    ? html`<${Avatar}
                          person=${store.state.users.find((each) => each.id === me.id) ?? me}
                          size=${20}
                      />`
                    : html`<${Icon} name="users" size=${19} />`,
                { title: `${me?.name ?? "Account"} · ${role}` },
            ),
    };
    const entries = slotItems("rail", {
        mobile,
        folded,
        place: (id) => places[id](),
        pin: (item) => drawPin(item),
    }).filter((entry) => !mobile || !isPin(entry));
    const account = entries.find(({ id }) => id === "core:account")?.node;

    /** Items in their order: pins that stand together scroll in a group. */
    const items = (shown = entries) => {
        const nodes = [];
        let group = null;
        let groups = 0;

        for (const entry of shown) {
            if (!isPin(entry)) {
                group = null;
                nodes.push(entry.node);
            } else if (group) {
                group.push(entry.node);
            } else {
                group = [entry.node];
                nodes.push(html`<${PinGroup} key=${`pins:${groups++}`}>${group}<//>`);
            }
        }

        return nodes;
    };

    const own = entries.filter(({ id }) => id !== "core:account");
    const one = (id) => () => own.find((entry) => entry.id === `core:${id}`)?.node ?? places[id]();
    const builtIn = () => html`
        <${RailEdge}
            rail=${rail}
            mobile=${flat}
            at=${`${active}:${folded}:${across}:${entries.map(({ id }) => id).join()}:${sessions.length}:${canStart}:${prefs().density}`}
        />
        ${
            !mobile &&
            !slim &&
            html`<button
                class="rail-brand"
                data-part="brand-mark"
                title="Home"
                aria-label="Home"
                onClick=${toSessions}
            >
                <span aria-hidden="true">π</span>
            </button>`
        }
        ${items(own)}
    `;
    // What an item of a person's own navigation is, and does, as its button here would.
    const destinations = {
        "core:sessions": ["Sessions", needs, "sessions"],
        "core:activity": ["Activity", work.working + work.waiting, "activity"],
        "core:tools": ["Tools", 0, "tools"],
    };

    const describe = () => {
        const pins = new Map(mobile ? [] : resolvedRailPins().map((pin) => [pin.id, pin]));
        const listed = [...new Set([...own.map(({ id }) => id), ...pins.keys()])]
            .map((id) => {
                const pin = pins.get(id);
                const [label, count, name] = destinations[id] ?? [];

                if (!pin && !label) {
                    return id === "core:assistant" && showAssistant
                        ? { id, label: "Assistant", badge: "", active: false }
                        : null;
                }

                return Object.freeze(
                    pin
                        ? { id, label: pin.title, badge: pin.badge, active: pin.open }
                        : {
                              id,
                              label,
                              badge: count > 0 ? String(count) : "",
                              active: name === active,
                          },
                );
            })
            .filter(Boolean);

        return {
            model: {
                location: mobile ? "bar" : "rail",
                across: flat,
                folded,
                active: active && `core:${active}`,
                needsYou: needs,
                working: work.working,
                waiting: work.waiting,
                items: Object.freeze(listed),
            },
            actions: {
                open(id) {
                    if (destinations[id]) {
                        select(destinations[id][2]);
                    } else if (id === "core:assistant" && showAssistant) {
                        openAssistant();
                    } else {
                        resolvedRailPins()
                            .find((pin) => pin.id === id)
                            ?.onClick();
                    }
                },
                home: toSessions,
            },
            parts: {
                Items: builtIn,
                Sessions: one("sessions"),
                Activity: one("activity"),
                Assistant: one("assistant"),
                Tools: one("tools"),
                Tiles: () => html`<${RailTiles} />`,
                Pins: () => items(entries.filter(isPin)),
            },
            exclusive: ["Sessions", "Activity", "Assistant", "Tools", "Tiles", "Pins"].map(
                (part) => ["Items", part],
            ),
        };
    };

    // The bar's columns are as many as its places.
    return html`<nav
        class=${`rail places-rail ${mobile ? "mobile-rail" : "desktop-rail"} ${across ? "across" : ""}`}
        style=${mobile ? `--places:${entries.length}` : undefined}
        data-part="rail"
        aria-label="Main navigation"
        ref=${track}
    >
        <${Drawn} name="navigation" />
        ${renderView(
            "navigation",
            () => html`${builtIn()}${account}`,
            describe,
            (node) => html`
                <div class="navigation-view" data-part="navigation-view">${node}</div>
                <${EssentialNav} />
            `,
        )}
    </nav>`;
}

/** The numbered sessions, badges, avatar, and selected destination, but not each streaming answer. */
const RAIL_KEYS = [
    "sessions",
    "users",
    "server",
    "me",
    "pinned",
    "unread",
    "peekSeen",
    "conversationId",
    "over",
    "chatRead",
    "chatReads",
    "appearance",
    "board",
    "drawer",
    "pip",
    "pipOpen",
    "pipSeen",
    "page",
    "extPanel",
    "family",
    "sheet",
    "extensionsRev",
    "missing",
    "widgetFavorites",
    "widgets",
    "widgetSaid",
];

/** Drawn again only when what it reads changes (`RAIL_KEYS`): not as an answer streams. */
export const RailNav = drawnFor(RAIL_KEYS, Rail);

/** The sidebar's list is this wide at least and at most; the rail beside it stays 64px. */
const RAIL_WIDTH = 65;
const LIST_MIN = 204;
const LIST_MAX = 464;

/** Drag the sidebar's right edge to resize its list; a double click puts it back to its usual width. */
export function ResizeHandle() {
    const ref = useRef(null);
    // A theme may put the sidebar on the right: the handle goes to its other edge, and drags the other way.
    const side = useSide(ref, (handle) => handle.parentElement);

    const start = (event) => {
        if (event.button !== 0) {
            return;
        }

        event.preventDefault();
        const sidebar = event.currentTarget.parentElement;
        const box = sidebar.getBoundingClientRect();
        // The rail and the borders, which keep their width.
        const list = sidebar.querySelector(".sidebar-clip > :is(.sessions, .sheet-host)");
        const rest = sidebar.offsetWidth - (list?.offsetWidth ?? 0);
        // The saved width counts the rail, which a person's own workspace can put elsewhere.
        const apart = sidebar.querySelector(".rail") ? 0 : RAIL_WIDTH;
        const limit = getComputedStyle(sidebar).maxWidth;
        const max = Math.min(
            LIST_MAX + rest,
            limit.endsWith("px") ? parseFloat(limit) : innerWidth * 0.4,
        );

        // The sidebar's own width as it moves; then `--sidebar-w` on the page's root (theme.js), once.
        dragWidth(event, {
            element: sidebar,
            property: "width",
            widthAt: (each) => {
                const across =
                    side === "right" ? box.right - each.clientX : each.clientX - box.left;

                return Math.round(Math.min(max, Math.max(LIST_MIN + rest, across)));
            },
            done: (width) => setPrefs({ sidebarWidth: width + apart }),
        });
    };

    return html`<div
        class=${`resize-handle ${side === "right" ? "at-left" : ""}`}
        ref=${ref}
        role="separator"
        aria-orientation="vertical"
        title="Drag to resize"
        onPointerDown=${start}
        onDblClick=${() => setPrefs({ sidebarWidth: undefined })}
    ></div>`;
}

/** The rail and the session list, sliding in from the left on narrow screens. */
export function Drawer() {
    const [open, leaving] = usePresence(store.state.drawer || null, 200);
    const ref = useRef(null);
    const close = () => store.set({ drawer: false });
    // A theme may slide it in from the right: it is dragged back that way.
    const side = useSide(ref);
    const beside = TOUCH_WIDE.matches && !LIST_OVER.matches && drawn("sessions");

    useBack(store.state.drawer === true, close);
    // Unfolded or turned, the screen has the list beside the conversation.
    useEffect(() => {
        if (beside && store.state.drawer) {
            close();
        }
    }, [beside]);
    // Not under a row's actions, which a long press opens over it: the finger that opened them may still move.
    useDragToClose(ref, {
        dir: side,
        onClose: close,
        enabled: Boolean(open) && !leaving && !store.state.sheet,
    });
    // Esc closes it, as it does a sheet; one over it closes first.
    useEffect(() => {
        if (!open || leaving) {
            return undefined;
        }

        const onKey = (event) => {
            if (
                event.key === "Escape" &&
                !event.defaultPrevented &&
                !store.state.sheet &&
                !store.state.launcher
            ) {
                event.preventDefault();
                close();
            }
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, [open, leaving]);

    if (!open) {
        return null;
    }

    return html`<div class=${leaving ? "leaving" : ""} inert=${leaving}>
        <div
            class="overlay drawer-overlay"
            data-part="scrim"
            data-for="drawer"
            onMouseDown=${scrimPress(close)}
        >
            <aside
                class="drawer"
                data-part="drawer"
                data-state=${leaving ? "closing" : undefined}
                ref=${ref}
            >
                ${!WIDE.matches && html`<${PinStrip} onPick=${close} />`}
                <${SessionList} compact=${true} />
            </aside>
        </div>
    </div>`;
}
