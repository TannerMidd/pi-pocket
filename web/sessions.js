// The sidebar: the rail (Pi, the tools, and you; folded, numbered sessions too) and the session list beside it, in the
// sidebar, the drawer, and a phone's home screen; and the order and archiving of sessions.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { isNetworkError, NETWORK_ERROR_MESSAGE } from "./api-client.js";
import { useTouchHoldToTalk } from "./assistant-hold.js";
import { assistantEnabled, openAssistant } from "./assistant-mode.js";
import { Avatar, folderColor, initials } from "./avatar.js";
import { goBack, routeUnder, useBack } from "./back.js";
import { sessionInfo } from "./extension-ui.js";
import { useDragToClose } from "./gestures.js";
import { keyHint } from "./keys.js";
import { pipUnread } from "./pip.js";
import { drawPin, isPin, PinGroup, PinStrip, resolvedRailPins } from "./rail-pins.js";
import { atWork, belongsTo, familyIndex } from "./session-tree.js";
import { SESSION_PARTS } from "./shipped-points.js";
import { defineItem, slotItems } from "./slots.js";
import {
    actions,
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
    toSessions,
    worktreeReleasedOf,
} from "./store.js";
import { dismiss as dismissSubagent } from "./subagents.js";
import { finishedUnseen, fromServer, markSeen, restoreSeen, seenSnapshot } from "./seen.js";
import { isRailPinned, motionLevel, prefs, setPrefs, toggleList } from "./theme.js";
import { renderView, viewKey } from "./views.js";
import { LIST_OVER, TOUCH_WIDE, WIDE } from "./wide.js";
import { Drawn, drawn } from "./workspace-parts.js";
import {
    dragWidth,
    drawnFor,
    html,
    Icon,
    railState,
    scrimPress,
    Slide,
    timeAgo,
    usePresence,
    useScrollMore,
    useSide,
    useSlide,
} from "./ui.js";
import { currentWorkspace, startInWorkspace, workspacesOn } from "./workspaces.js";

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

/** Failed subagents nobody has dealt with (seen or dismissed), of a session's counts or the rail's totals. */
export const failing = (counts) => (counts?.failed ?? 0) - (counts?.dealt ?? 0);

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

/**
 * Open a session's actions, as a finger held on its row does. `selection` is the list that its Select goes on in, and
 * `at` where a menu opens for a pointer or a key.
 */
export function openRowMenu(id, selection = null, at = undefined) {
    const session = store.state.sessions.find((each) => each.id === id);

    if (session && (!session.archived || canSteer())) {
        pressedIn = selection;
        // Over the drawer, which stays: Select goes on there.
        store.set({ sheet: { type: "session", id, ...(at && { at: { x: at.x, y: at.y } }) } });
    }
}

/** Whether `after` holds the same values as `before`, key by key (both with the same keys). */
function sameValues(before, after) {
    for (const key in after) {
        if (!Object.is(before[key], after[key])) {
            return false;
        }
    }

    return true;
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

/** A run can end long after its session moved up the list. Date the wait or run when known. */
export function sessionTime(session, unseen) {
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

        return {
            text: "Working",
            indicated: true,
            label: mark.shape === "working" ? mark.label : "Running commands in the background",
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

// ─── The session list's place ────────────────────────────────────────────────
// A module draws the list: `pocket-sessions` (`DEFAULTS` in `shipped-points.js`), or this person's own. Here is what
// outlives whoever draws it: what the list searches for, which part of it shows, and a note that the module keeps
// (`kept`), so a new version goes on where the one before was. And a plain list for when no module draws one.

/** How many sessions the plain list draws at first. */
const PLAIN_ROWS = 60;
const KEPT_BYTES = 20_000;
const NOTHING = Object.freeze({});
/** What the lists leave for the next one to draw them: on a phone the list goes when a session opens. */
const listKept = { query: "", kept: NOTHING };
const drawerKept = { query: "", kept: NOTHING };

addEventListener("pocket:signedOut", () => {
    for (const place of [listKept, drawerKept]) {
        Object.assign(place, { query: "", kept: NOTHING });
    }
});

const isWord = (value) => typeof value === "string" && value.length <= 40;
const isCount = (value) => Number.isFinite(value) && value >= 0;
/** What the index of sessions keeps, in the route that opened it (`family-route.js`): Back shows it as it was. */
const VISIT = {
    page: Number.isSafeInteger,
    filter: isWord,
    sort: isWord,
    scroll: isCount,
    focus: (value) => value === null || Number.isSafeInteger(value),
    seek: (value) => typeof value === "boolean",
};

/** Keep `patch` for whoever draws this list next: plain data, and little of it. */
function keep(place, visit, patch) {
    if (visit) {
        for (const [key, value] of Object.entries(patch)) {
            if (Object.hasOwn(VISIT, key) && VISIT[key](value)) {
                visit[key] = value;
            }
        }

        return;
    }

    const text = JSON.stringify({ ...place.kept, ...patch });

    if (text.length <= KEPT_BYTES) {
        place.kept = Object.freeze(JSON.parse(text));
    }
}

const visitOf = (visit) =>
    Object.freeze(Object.fromEntries(Object.keys(VISIT).map((key) => [key, visit[key]])));

const isListed = (id) => store.state.sessions.some((session) => session.id === id);

/** The sessions of an index's `scope`, or of the plain list: what needs the person, then as Alt and a digit open them. */
function plainSessions(scope, needle) {
    const { sessions, pinned } = store.state;
    const { nodes } = familyIndex(sessions);
    const lead = nodes.get(Number(scope));

    if (!scope && needle === "") {
        const needs = sessions.filter((session) => !session.archived && needOf(session));

        return [...new Set([...needs, ...workspaceOrder()])];
    }

    return sessions.filter(
        (session) =>
            !session.archived &&
            `${session.title ?? "New session"} ${session.cwd}`.toLowerCase().includes(needle) &&
            (!scope ||
                scope === "all" ||
                (scope === "work" && (atWork(session) || pinned.includes(session.id))) ||
                (scope === "attention" && needOf(session) !== null) ||
                belongsTo(nodes.get(session.id), lead)),
    );
}

function PlainRow({ session, open }) {
    const mark = sessionMark(session);
    const unseen = finishedUnseen(session);
    const status = sessionStatus(session, {
        mark,
        unseen,
        marked: isUnread(session.id),
        unread: collab() && !open && sessionUnread(session),
    });
    const title = session.title ?? "New session";

    return html`<div
        class=${`session-row ${open ? "active" : ""}`}
        data-part="session-row"
        data-state=${ROW_STATES[mark.shape.split(" ")[0]]}
        data-id=${session.id}
    >
        <button
            class="session"
            data-part="session-button"
            aria-current=${open ? "page" : undefined}
            title=${title}
            onClick=${() => navigate(session.id)}
            onContextMenu=${(event) => {
                event.preventDefault();
                openRowMenu(session.id);
            }}
        >
            <span class="session-mark">
                <span
                    class=${`state-mark ${mark.shape}`}
                    data-part="session-mark"
                    style=${`--folder:${folderColor(session.cwd)}`}
                    aria-hidden="true"
                ></span>
            </span>
            <span class="session-title">${title}</span>
            <span class="session-side">
                ${
                    status
                        ? html`<span class=${`session-status ${status.alert ? "failed" : ""}`}>
                              ${status.text}
                          </span>`
                        : html`<span class="session-time">${sessionAge(session, unseen)}</span>`
                }
            </span>
        </button>
    </div>`;
}

const plainHead = ({ scope }, { newSession, back }) =>
    scope
        ? html`<header class="family-head">
            <button class="button" aria-label="Back from session index" onClick=${back}>
                <${Icon} name="back" size=${16} /> Back
            </button>
            <h1 class="family-heading" tabindex="-1">Sessions</h1>
        </header>`
        : html`<div class="sessions-head">
            <span class="sessions-summary">
                <span class="sessions-name" data-part="session-list-title">Sessions</span>
            </span>
            ${
                newSession &&
                html`<button class="new-button" aria-label="New session" onClick=${newSession}>
                    <${Icon} name="plus" size=${14} />
                    <span>New</span>
                </button>`
            }
        </div>`;

const plainSearch = ({ query }, { search }) => html`<label
    class=${`search ${query ? "filled" : ""}`}
    data-part="session-search"
>
    <${Icon} name="search" size=${14} />
    <input
        data-family-open="search"
        placeholder="Search titles or folders"
        aria-label="Search sessions"
        value=${query}
        onInput=${(event) => search(event.currentTarget.value)}
        onKeyDown=${(event) => {
            if (event.key === "Escape" && query !== "") {
                event.preventDefault();
                search("");
            }
        }}
    />
</label>`;

function PlainRows({ scope, query, loaded, activeId }) {
    const [all, showAll] = useState(false);
    const shown = loaded ? plainSessions(scope, query.trim().toLowerCase()) : [];
    const rows = all ? shown : shown.slice(0, PLAIN_ROWS);

    return html`<div class="session-items" tabindex="-1">
        ${!loaded && html`<${LoadingSessions} />`}
        ${loaded && shown.length === 0 && html`<div class="sessions-empty"><p>No sessions.</p></div>`}
        ${rows.map(
            (session) =>
                html`<${PlainRow}
                    key=${session.id}
                    session=${session}
                    open=${session.id === activeId}
                />`,
        )}
        ${
            rows.length < shown.length &&
            html`<button class="more-needs" onClick=${() => showAll(true)}>
                Show ${shown.length - rows.length} more
            </button>`
        }
    </div>`;
}

const FIELD = ".search input";

/**
 * The list can change hands while a person is in it: its module came, went, or changed. The caret then stays in the
 * search, or the focus on the session it was on. `drawn`: who draws it now.
 */
function useKeptFocus(drawn, box) {
    const was = useRef({ drawn, at: null }).current;

    if (was.drawn !== drawn) {
        const at = document.activeElement;

        was.drawn = drawn;
        was.at = !box.current?.contains(at)
            ? null
            : at.matches(FIELD)
              ? { selector: FIELD, caret: [at.selectionStart, at.selectionEnd] }
              : { selector: `[data-id="${at.closest("[data-id]")?.dataset.id}"] > .session` };
    }

    useLayoutEffect(() => {
        const target = was.at && box.current?.querySelector(was.at.selector);

        if (target && target !== document.activeElement) {
            target.focus({ preventScroll: true });

            if (was.at.caret) {
                target.setSelectionRange(...was.at.caret);
            }
        }

        was.at = null;
    }, [drawn]);
}

function List({
    compact = false,
    explorer = null,
    canFind = false,
    inert = false,
    location = compact ? "drawer" : "home",
}) {
    const box = useRef(null);
    const place = compact ? drawerKept : listKept;
    // The drawer starts anew, but for one that Back brings back as it was.
    const [back] = useState(() => {
        const { drawerReturn } = store.state;

        if (compact) {
            Object.assign(drawerKept, {
                query: drawerReturn?.sideQuery ?? "",
                kept: drawerReturn ? drawerKept.kept : NOTHING,
            });
        }

        return compact ? drawerReturn : null;
    });
    const [query, setQuery] = useState(() => (explorer ?? place).query);
    const [tab, setTab] = useState(back?.sideTab ?? null);
    const slot = explorer ? SESSION_PARTS.index : "sessions";
    const canStart = canSteer() && !scoped();
    const workspace = currentWorkspace();

    useLayoutEffect(() => {
        if (compact && store.state.drawerReturn) {
            store.note({ drawerReturn: null });
        }
    }, []);
    // Until the sessions are here, a module leaves the place to the plain list.
    useKeptFocus(`${viewKey(slot)}:${store.state.sessionsLoaded}`, box);

    const model = {
        sessions: viewSessions(),
        activeId: markedOpen(),
        loaded: store.state.sessionsLoaded,
        location,
        query,
        tab,
        kept: explorer ? visitOf(explorer) : place.kept,
        ...(explorer && { scope: explorer.scope }),
    };
    const actions = {
        open: (id) => isListed(id) && navigate(id),
        openMenu: (id) => openRowMenu(id),
        search(text) {
            const next = String(text ?? "").slice(0, 200);

            (explorer ?? place).query = next;
            setQuery(next);
        },
        show: (next) => setTab(isWord(next) ? next : null),
        keep: (patch) => keep(place, explorer, patch),
        ...(canStart && {
            newSession: () =>
                workspace
                    ? startInWorkspace(workspace, ".new-button", true)
                    : openSheet({ type: "cwd", mode: "new", fromList: true }),
        }),
        ...(canFind && { find: () => openSheet({ type: "find", query }) }),
        ...(explorer && {
            back: () => (routeUnder() ? goBack() : navigate(null, { replace: true })),
        }),
    };
    const plain = {
        Header: () => plainHead(model, actions),
        Search: () => plainSearch(model, actions),
        Tabs: () => null,
        List: () => html`<${PlainRows} ...${model} />`,
    };
    // The parts that the module's own list is made of, for a person's own.
    const part = (name) => () =>
        renderView(SESSION_PARTS[name], plain[name], () => ({ props: { model, actions } }));
    const parts = Object.fromEntries(Object.keys(plain).map((name) => [name, part(name)]));
    const usual = () => html`${plain.Header()}${plain.Search()}${plain.List()}`;
    const body = explorer
        ? renderView(slot, usual, () => ({ props: { model, actions } }))
        : renderView(
              slot,
              usual,
              () => ({ model, actions, parts }),
              (node) => html`<div class="sessions-view" data-part="sessions-view">${node}</div>`,
          );

    return html`<div
        class=${`sessions ${explorer ? "family-explorer" : ""} ${compact ? "compact" : ""} ${explorer || workspacesOn() ? "" : "one-row"}`}
        data-part="session-list"
        inert=${inert}
        ref=${box}
    >
        ${body}
    </div>`;
}

/**
 * The store's keys the session list reads as it draws, itself and through what it calls: `prefs()` (`appearance`),
 * `canSteer()`, `scoped()`, and `collab()` (`me`, `server`), `isPinned` and `workspaceOrder` (`pinned`), `isUnread`
 * (`unread`), `sessionUnread` (`conversationId`, `chatRead`, `chatReads`, `me`), the session marked open (`over`, by
 * `openId`), `finishedUnseen` and `sessionMark` (`peekSeen`, and `server` for when this browser started), and which
 * module draws it (`extensionsRev`). What else a module reads, it follows itself (`session-list-service.js`).
 */
const LIST_KEYS = [
    "sessions",
    "sessionsLoaded",
    "server",
    "me",
    "pinned",
    "unread",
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

/** Drawn again only when what it reads changes (`LIST_KEYS`): not as an answer streams, nor for the connection. */
export const SessionList = drawnFor(LIST_KEYS, List);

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
