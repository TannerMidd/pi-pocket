// `core:session-list`: what a session list shows of the sessions, and what it can do with them
// (`pocket.use("core:session-list")`). Only what this person can see here already, and each action checks who asks when
// it is used. What a call says, and its answer, are the app's own: `Ask` draws them (`session-ask.js`). How the list
// looks, and what it puts where, is the module's: Pi Pocket's own is `pocket-sessions` in `src/server/extensions/`.
import { Avatar, folderColor } from "./avatar.js";
import {
    sessionActions,
    sessionChips,
    sessionFilters,
    sessionFilterTest,
    sessionWords,
} from "./extension-ui.js";
import { keyHint } from "./keys.js";
import { provideCore } from "./points.js";
import { finishedUnseen, fromServer } from "./seen.js";
import { answeredHere, SessionAsk } from "./session-ask.js";
import { DraftLabel } from "./session-draft.js";
import { atWork, descendantCount, familyAttention, familyIndex } from "./session-tree.js";
import {
    dismissFailures,
    failing,
    markRead,
    needOf,
    openRowMenu,
    sessionMark,
    sessionStatus,
    sessionTime,
    setArchived,
    viewSessions,
} from "./sessions.js";
import { nameOf } from "./sheets/paths.js";
import {
    canSteer,
    collab,
    isUnread,
    navigate,
    openFamily,
    openId,
    openSheet,
    sessionUnread,
    store,
    workspaceOrder,
    worktreeReleasedOf,
} from "./store.js";
import { isPinned, prefs, setPrefs, togglePin } from "./theme.js";
import { formatWhen, html, timeAgo } from "./ui.js";
import {
    currentWorkspace,
    folderOf,
    listWorkspaces,
    showWorkspace,
    workspaceColor,
    workspaceLetter,
    workspaceOf,
    workspacesOn,
} from "./workspaces.js";

const isPlain = (value) => typeof value === "object" && value !== null;

/** Whether two facts say the same: records of plain values, one level deep. */
const same = (before, after) =>
    Object.is(before, after) ||
    (isPlain(before) &&
        isPlain(after) &&
        Object.keys(after).length === Object.keys(before).length &&
        Object.keys(after).every((key) => Object.is(before[key], after[key])));

/** `next`, frozen, with each fact that says the same as `before`'s: `before` itself when all do. */
function settled(before, next) {
    let changed = before === undefined;

    for (const [key, value] of Object.entries(next)) {
        if (before !== undefined && same(before[key], value)) {
            next[key] = before[key];
        } else {
            changed = true;

            if (isPlain(value)) {
                Object.freeze(value);
            }
        }
    }

    return changed ? Object.freeze(next) : before;
}

// ─── Facts ───────────────────────────────────────────────────────────────────

/** Why a session needs the person, where its row has the words for it. A waiting call has them in `Ask`. */
function whyOf(session, need) {
    if (need === "failed") {
        return `Run failed${session.failure ? `: ${session.failure}` : ""}`;
    }

    if (need === "agents") {
        const names = (session.failedAgents ?? []).map((agent) => agent.name);
        const failed = failing(session.subagents);

        return failed === 1 && names.length > 0
            ? `Subagent ${names[0]} failed`
            : `${failed} subagents failed`;
    }

    return need === "ask" && !session.approval && session.card
        ? `Card · ${session.card.title}`
        : null;
}

/** What a list shows of one session, besides what every view gets of it (`viewSessions`). */
function factsOf(session, view, node, trouble, { home, grouped, open, me }) {
    const { id } = session;
    const marked = isUnread(id);
    const finished = finishedUnseen(session);
    const chat = collab() && id !== open && sessionUnread(session);
    const released = Boolean(worktreeReleasedOf(session));
    const mark = sessionMark(session);
    const status = sessionStatus(session, {
        mark,
        marked,
        unseen: finished,
        unread: chat,
        released,
    });
    const need = needOf(session);
    const agents = session.subagents ?? {};

    return {
        ...view,
        parentId: node.parent?.session.id ?? null,
        kids: node.children.length > 0 ? descendantCount(node) : null,
        trouble: trouble ? trouble.waiting + trouble.failed : 0,
        untitled: !session.title,
        folder: nameOf(session.cwd, home),
        root: (grouped ? folderOf(session) : session.cwd) ?? session.cwd,
        workspace: (grouped && workspaceOf(session)?.id) || null,
        color: folderColor(session.cwd),
        branch: (!released && session.worktree?.branch) || null,
        released,
        model: session.model ?? null,
        mark: { shape: mark.shape, label: mark.label },
        status: status && {
            text: status.text,
            label: status.label ?? status.text,
            alert: status.alert === true,
            indicated: status.indicated === true,
            showsUnread: status.showsUnread === true,
        },
        at: fromServer(sessionTime(session, finished)),
        endedAt: session.endedAt ?? null,
        limitedUntil: session.limited === undefined ? null : fromServer(session.limited),
        active: Boolean(atWork(session)),
        failed: session.failed === true,
        marked,
        finished,
        chat,
        moving: store.state.moving[id] !== undefined,
        waits:
            need === "ask"
                ? {
                      since: session.approval?.at ?? 0,
                      calls: session.approval?.count ?? 0,
                      card: Boolean(session.card),
                  }
                : null,
        answered: answeredHere(session),
        why: whyOf(session, need),
        // A failed subagent is dealt with by someone who steers; a failed run is only seen, which anyone can do.
        dismissible:
            need === "failed" ||
            (need === "agents" && canSteer() && (session.failedAgents ?? []).length > 0),
        agents: {
            working: agents.working ?? 0,
            waiting: agents.waiting ?? 0,
            failed: failing(agents),
        },
        background: session.background ?? 0,
        person: (collab() && (session.people ?? []).some((each) => each.id !== me?.id)) || false,
    };
}

/** What the facts are made from: they are worked out again only when one of these changes. */
const sourcesOf = (state) => [
    state.sessions,
    state.sessionsLoaded,
    state.server,
    state.me,
    state.pinned,
    state.unread,
    state.moving,
    state.answeredAsks,
    state.chatRead,
    state.chatReads,
    state.peekSeen,
    state.appearance,
    state.workspace,
    state.workspaces,
    state.family,
    // Modules' chips, words, filters, and actions.
    state.extensionsRev,
    openId(state),
    state.view.conversation?.worktreeReleased ? state.view.conversation.id : null,
];

let last = { sources: [], byId: new Map(), workspaces: new Map(), facts: null };

const workspaceFacts = (item) =>
    settled(last.workspaces.get(item.id), {
        id: item.id,
        name: item.name,
        letter: workspaceLetter(item),
        color: workspaceColor(item),
        folders: [...item.folders],
    });

/** `next`, or `before` when it lists the same. */
const sameList = (before, next) => (before && same(before, next) ? before : Object.freeze(next));

/** The same frozen object until something of it changes, and so is each session in it. */
function get() {
    const { state } = store;
    const sources = sourcesOf(state);

    if (last.facts && sources.every((value, at) => Object.is(value, last.sources[at]))) {
        return last.facts;
    }

    const { sessions, server, me } = state;
    const index = familyIndex(sessions);
    const trouble = familyAttention(index, needOf);
    const views = new Map(viewSessions().map((view) => [view.id, view]));
    const grouped = workspacesOn();
    const about = { home: server?.home, grouped, open: openId(state), me };
    const byId = new Map();

    for (const session of sessions) {
        const node = index.nodes.get(session.id);
        const next = factsOf(session, views.get(session.id), node, trouble.get(node), about);

        byId.set(session.id, settled(last.byId.get(session.id), next));
    }

    const workspaces = new Map(
        (grouped ? listWorkspaces() : []).map((item) => [item.id, workspaceFacts(item)]),
    );
    const { group, sessionDetails } = prefs();
    const before = last.facts;

    last = {
        sources,
        byId,
        workspaces,
        facts: Object.freeze({
            loaded: state.sessionsLoaded,
            sessions: sameList(before?.sessions, [...byId.values()]),
            pinned: sameList(before?.pinned, [...state.pinned]),
            openId: openId(state),
            grouped,
            workspace: workspaces.get(currentWorkspace()?.id) ?? null,
            workspaces: sameList(before?.workspaces, [...workspaces.values()]),
            group: group === "folder" || group === "priority" ? group : "recent",
            details: sessionDetails === true,
            canSteer: canSteer(),
            indexOpen: Boolean(state.family),
            startHint: keyHint("core:new-session"),
        }),
    };

    return last.facts;
}

// ─── What modules add to the list ────────────────────────────────────────────

/** `read()`, the same until modules or this person's role change: rows that got it need not draw again. */
function perRevision(read) {
    let kept = { from: [], value: null };

    return () => {
        const from = [store.state.extensionsRev, store.state.me, store.state.server];

        if (kept.value === null || from.some((value, at) => value !== kept.from[at])) {
            kept = { from, value: Object.freeze(read()) };
        }

        return kept.value;
    };
}

const actionsNow = perRevision(sessionActions);
const filtersNow = perRevision(sessionFilters);

let found = { sessions: null, byId: new Map() };

/** One of the sessions in this person's list, by id. */
function sessionOf(id) {
    const { sessions } = store.state;

    if (found.sessions !== sessions) {
        found = { sessions, byId: new Map(sessions.map((session) => [session.id, session])) };
    }

    return found.byId.get(id);
}

/** The sessions of `ids` that are in this person's list. */
const listed = (ids) => [ids].flat().map(sessionOf).filter(Boolean);
const NONE = Object.freeze([]);

// ─── The app's own drawing ───────────────────────────────────────────────────

/** Says that a session has a draft here, and what kind. A module gets a place for it, not the words. */
function Draft({ id, labelId }) {
    const session = sessionOf(id);

    return session && html`<${DraftLabel} session=${session} labelId=${labelId} />`;
}

/** The picture of someone else in a session. */
function Person({ id, size = 18 }) {
    const person = sessionOf(id)?.people?.find((each) => each.id !== store.state.me?.id);

    return person && html`<${Avatar} person=${person} size=${size} />`;
}

const SCOPES = ["all", "work", "attention"];
const FILTERS = ["all", "attention", "working", "pinned", "archived"];
const GROUPS = ["recent", "folder", "priority"];

provideCore(
    "session-list",
    Object.freeze({
        get,
        /** Calls `run` when a fact changes, or the connection does. Returns how to stop. */
        subscribe(run) {
            let seen = get();
            let { connection } = store.state;

            return store.subscribe((state) => {
                const now = get();

                if (now !== seen || state.connection !== connection) {
                    seen = now;
                    connection = state.connection;
                    run();
                }
            });
        },
        connection: () => store.state.connection,
        order: () => workspaceOrder().map(({ id }) => id),
        ago: (at) => timeAgo(at),
        when: (at) => formatWhen(at),
        keysFree: () => !store.state.sheet && !store.state.launcher,
        // What modules add (`pocket.sessionChips` and the rest).
        chips: (id) => (sessionOf(id) ? sessionChips(sessionOf(id)) : NONE),
        words: (id) => (sessionOf(id) ? sessionWords(sessionOf(id)) : NONE),
        actions: actionsNow,
        filters: filtersNow,
        filter() {
            const test = sessionFilterTest();

            return test && ((id) => Boolean(sessionOf(id) && test(sessionOf(id))));
        },
        Draft,
        Person,
        Ask: SessionAsk,
        menu(id, { at, selection } = {}) {
            openRowMenu(id, selection ? { current: selection } : null, at);
        },
        archive(ids, archived) {
            if (canSteer()) {
                void setArchived(
                    listed(ids).map(({ id }) => id),
                    archived === true,
                );
            }
        },
        pin(ids, pinned) {
            for (const { id } of listed(ids)) {
                if (isPinned(id) !== pinned) {
                    togglePin(id);
                }
            }
        },
        markRead(ids) {
            const sessions = listed(ids);

            if (sessions.length > 0) {
                markRead(sessions);
            }
        },
        dismiss(ids) {
            const sessions = listed(ids);

            if (sessions.length > 0) {
                void dismissFailures(sessions);
            }
        },
        openCard(id) {
            const card = sessionOf(id)?.card;

            if (card) {
                navigate(card.conversationId);
            }
        },
        index(scope, { query = "", filter = "all", from } = {}) {
            if ((SCOPES.includes(scope) || sessionOf(Number(scope))) && FILTERS.includes(filter)) {
                openFamily(
                    scope,
                    String(query).slice(0, 200),
                    from instanceof Element ? from : undefined,
                    filter,
                );
            }
        },
        launcher: () => store.set({ launcher: true, drawer: false }),
        chooseWorkspace() {
            if (workspacesOn()) {
                openSheet({ type: "workspaces" });
            }
        },
        showWorkspace(id) {
            if (id === null || listWorkspaces().some((item) => item.id === id)) {
                showWorkspace(id);
            }
        },
        setGroup(group) {
            if (GROUPS.includes(group)) {
                setPrefs({ group });
            }
        },
    }),
);
