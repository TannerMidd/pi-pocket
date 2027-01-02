// The app's one state object (`store`), and what it starts with. Every module of the store imports it from here; none
// keeps a copy. `store.js` re-exports all of it.
import { routeState } from "./back.js";
import { inPane } from "./pane-context.js";
import { familyIndex, recentRows } from "./session-tree.js";
import { routeFamily } from "./family-route.js";

/** A random id. crypto.randomUUID only exists on https and localhost pages; plain-http network addresses lack it. */
export function uid() {
    if (typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }

    const bytes = crypto.getRandomValues(new Uint8Array(16));

    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** How many transcript rows a session shows when opened; "Show earlier messages" adds this many more. */
export const TRANSCRIPT_ROWS = 60;

const UNREAD_KEY = "pocket.unread";

/** Sessions this browser has marked unread, like the pinned list beside it (`pocket.unread`). */
function unreadOf() {
    try {
        const ids = JSON.parse(localStorage.getItem(UNREAD_KEY) ?? "[]");

        return Array.isArray(ids) ? ids : [];
    } catch {
        return [];
    }
}

/** How far this browser has read a session's chat: the time of the newest message seen, in `pocket.chatRead.<id>`. */
export const CHAT_READ_PREFIX = "pocket.chatRead.";

/**
 * Every session's read time, by id, from local storage. Read once at load and kept in the store (`chatReads`): the list
 * asks for each row as it draws, and storage is slow to ask.
 */
export function readChatReads() {
    const reads = {};

    for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        const at = key?.startsWith(CHAT_READ_PREFIX) ? Number(localStorage.getItem(key)) : 0;

        if (at > 0) {
            reads[key.slice(CHAT_READ_PREFIX.length)] = at;
        }
    }

    return reads;
}

const firstReads = readChatReads();

// A duplicated tab inherits sessionStorage, but its visibility must not change the original's.
export const TAB = uid();

// A document has its own TAB. Even a switch away and back in one render retires the previous visit.
// Publish the replacement before abort: an abort listener can synchronously read the new state.
let visit = new AbortController();

export const sessionVisit = () => visit.signal;

function endVisit() {
    const previous = visit;

    visit = new AbortController();
    previous.abort();
}

addEventListener("pocket:signedOut", endVisit);
addEventListener("pagehide", (event) => {
    if (!event.persisted) {
        visit.abort();
    }
});

export const emptyView = () => ({
    conversation: null,
    entries: new Map(),
    order: [],
    live: { busy: false },
    inbox: [],
    agent: null,
    stats: { cost: 0 },
    clients: 0,
    viewers: [],
    approvals: [],
    artifacts: [],
    artifactsEnded: {},
    /** Pocket Surfaces by id (`surfaces.js`): the server sends a surface again only when its revision is new. */
    surfaces: {},
    subagents: [],
    authors: {},
    linkedPeers: {},
    reactions: {},
    pins: [],
    turns: { on: false, asks: [] },
    decisions: {},
    plan: { on: false },
    schedules: [],
    goal: null,
    folderWait: null,
    watch: null,
    branch: null,
    subagentsHeld: null,
    linkedReportsHeld: null,
    held: [],
});

/**
 * The connection's `connect` and `reconnectNow`, which `store.js` keeps with the event stream. The modules split out of
 * it call them through here, since they cannot import `store.js` back; `store.js` sets them as it loads.
 */
export const transport = { connect() {}, reconnectNow() {} };

export const store = {
    state: {
        me: undefined, // undefined: unknown, null: signed out
        users: [],
        models: [],
        /** This tab's shared model refresh state and last result (`model-refresh.js`). */
        modelRefresh: { loading: false, result: null, error: null },
        guard: null,
        server: null,
        sessions: [],
        /** This person's favorite folders, in shortcut order, sent by the server to every signed-in device. */
        folderFavorites: [],
        /** What this person named (`workspaces.js`), and the one this browser shows: null, all; undefined, not read yet. */
        workspaces: null,
        workspace: undefined,
        /**
         * When this person looked at sessions on any of their devices, by id, on the server's clock: what the server
         * sends (`seen`), which `seen.js` takes into `peekSeen` when it is later.
         */
        seenRemote: {},
        /** False until the server's first session list arrives: an empty list until then means "not here yet". */
        sessionsLoaded: false,
        /** Sessions on their way into the archive (true) or out of it (false), by id, until the list catches up (`sessions.js`). */
        moving: {},
        /** Calls answered from a session list, by id, until the list says so (`session-ask.js`). */
        answeredAsks: {},
        /** Sessions marked unread in this browser: an id each, until opened again. */
        unread: unreadOf(),
        conversationId: routeConversation(),
        /** The route this one was opened over, as a board is (`navigate`'s `over`): `{ id }`, null for home; else null. */
        over: routeOver(),
        family: routeFamily(),
        fromIndex: routeState("fromIndex") === true,
        view: emptyView(),
        /** How far this browser has read each session's chat, by id: what `pocket.chatRead.<id>` keeps. */
        chatReads: firstReads,
        ...peopleFor(routeConversation(), firstReads),
        history: null,
        /** Metadata for the loaded archived history window (`{ detached, aroundEntryId, hasOlder } | null`). */
        historyMeta: null,
        /** The id of the oldest transcript entry shown, or null for the newest `TRANSCRIPT_ROWS` rows. */
        transcriptFrom: null,
        /**
         * Where the reader of the transcript is, when not at the bottom: `{ keep }`, its distance from the bottom (scroll
         * height less scroll top). Kept with a session's view as the tab leaves it (`keepView`), to open there again.
         */
        transcriptPlace: null,
        /**
         * A kept session this tab goes back to, which changed while it was away, held behind the loading screen until the
         * server's view of it comes (Appearance's Wait for updates, `holdsFor`): its id, or null.
         */
        holding: null,
        missing: null,
        connection: "connecting",
        notices: [],
        sheet: null,
        /** The owner opened the walkthrough from the menu (`onboarding.js`). A new profile's shows without it. */
        setup: false,
        drawer: false,
        auth: null,
        /** A transcript message the next chat message discusses: `{ entryId, text }`. */
        chatQuote: null,
        /**
         * The passages Reply quoted that wait for the session's message box, in order: `[{ text }]`. The box takes each
         * as it can (not while a send is on its way). Leaving the session drops them.
         */
        replyQuotes: [],
        /**
         * A passage PiP's next message quotes (Ask PiP, or Reply on PiP's own board): `{ text, session? }`, with the
         * session it came from. One for PiP wherever it shows, so moving PiP between its places keeps it as it is.
         */
        pipQuote: null,
        /** Text to put into the message box to Pi: `{ text, n }`, picked up by the composer. */
        composerInsert: null,
        /** Pi's prompt templates for a conversation's folder: `{ conversationId, at, list }`. */
        templates: null,
        /** Whether Pi trusts a conversation's project, for its own skills (`trust.js`): `{ conversationId, cwd, info }`. */
        trust: null,
        /** The conversation whose work bar is unfolded, a row for each worker and subagent (`team-bar.js`); null for none. */
        teamOpen: null,
        /**
         * What shows in the conversation's place: `"subagents"`, the subagents board (`subagents-board.js`), or
         * `"running"`, the Running now board (`running-board.js`); false for neither.
         */
        board: false,
        /** Every subagent in every session, while the board shows; null until the server's first list arrives. */
        boardAgents: null,
        /** An extension's page in the conversation's place, as the board shows (`extension-ui.js`): `{ module, id }`. */
        page: null,
        /**
         * An extension's panel beside the conversation, where the Browser and Files panels dock (`extension-ui.js`):
         * `{ module, id }`. Kept for each session, like the browser's.
         */
        extPanel: null,
        /** The open widgets of this person on this device (`widget-target.js`). */
        widgets: { v: 1, widgets: [], docks: {} },
        /** The widget open as a sheet on a phone. */
        widgetSheet: null,
        /** Extensions' top bar buttons that have no room there now, by item id: the menu lists them. */
        barLeft: [],
        /** Counts changes to what extensions' browser modules add (`extension-ui.js`), so what shows them draws again. */
        extensionsRev: 0,
        /** Counts the lists of files for @ mentions that arrived; the lists themselves are kept in `files.js`. */
        filesLoaded: 0,
        /** `!` commands this tab started that have no entry yet: `{ taskId, command, conversationId, at }`. */
        pendingShells: [],
        /** The session's browser page as the server last told: address, title, loading, size (`browser-service.js`). */
        browser: null,
        /** The Browser panel shows. Kept for each session, like the other panels' (`panel-layout.js`). */
        browserOpen: false,
        /** The Files panel shows (the `pocket-files` module); kept for each session, like the browser's. */
        filesOpen: false,
        /**
         * The Files panel's tab, `files` or `changes`, as a layout from before 1.0.0 has it. Nothing here changes it: the
         * module keeps the tab now, and reads this for a session where it kept none (`olderTab`, `files-service.js`).
         */
        filesTab: "files",
        /** The People panel shows beside the conversation on wide screens; kept for each session, like the browser's. */
        peopleOpen: false,
        /** The last request to show the People panel: which tab and chat message, and a count that tells requests apart. */
        peopleAsk: { tab: null, highlight: null, n: 0 },
        /** This person's PiP, as the server last told (`{ id, busy, endedAt }`); null when they have none yet. */
        pip: null,
        /** Each provider's usage left, from its last response: `{ at, providers }`, for the owner only (`usage.js`). */
        usage: null,
        /** The PiP panel shows; kept per tab, like the browser's, so the reload after a live edit keeps it. */
        pipOpen: !inPane && sessionStorage.getItem("pocket.pip") === "1",
        /** PiP's conversation, while the panel shows. */
        pipView: emptyView(),
    },
    listeners: new Set(),
    /**
     * Change the state: by a patch, or by what a function of the state returns. The function runs first, so a change
     * it makes on the way (a notice, say) is kept, not overwritten by the state as it was before.
     */
    set(patch) {
        const change = typeof patch === "function" ? patch(this.state) : patch;

        const before = this.state;

        this.state = { ...before, ...change };

        if (
            before.conversationId !== this.state.conversationId ||
            before.me?.id !== this.state.me?.id ||
            before.me?.role !== this.state.me?.role ||
            before.me?.sessions !== this.state.me?.sessions ||
            before.missing !== this.state.missing
        ) {
            endVisit();
        }

        for (const listener of this.listeners) {
            listener(this.state);
        }
    },
    /**
     * Change the state without drawing anything again: for what the last draw already showed, so a draw for it would
     * change nothing on screen. Kept in the same state object, which `apartFromViews` compares, so the next change draws
     * as if this one was always there.
     */
    note(patch) {
        Object.assign(this.state, patch);
    },
    subscribe(listener) {
        this.listeners.add(listener);

        return () => this.listeners.delete(listener);
    },
    reconnectNow() {
        transport.reconnectNow();
    },
};

/**
 * Whether a feature runs on the server: `featureOn("plan")` for `pocket-plan`, or another module that does its work
 * (`cap:plan`). `hello` says so again when that changes. It is for controls and words only: the server checks each call.
 */
export const featureOn = (name) =>
    store.state.server?.extensions?.includes(`pocket-${name}`) === true;

/** The marked-unread ids as a set, made again only when the list changes: rows ask for each session as they draw. */
let unreadSet = { list: null, set: new Set() };

export function isUnread(id) {
    const list = store.state.unread;

    if (unreadSet.list !== list) {
        unreadSet = { list, set: new Set(list) };
    }

    return unreadSet.set.has(id);
}

/** Mark a session unread, or clear it again, in this browser only. Opening the session clears it (`opened`). */
export function setUnread(id, unread) {
    const next = unread
        ? [...new Set([...store.state.unread, id])]
        : store.state.unread.filter((each) => each !== id);

    localStorage.setItem(UNREAD_KEY, JSON.stringify(next));
    store.set({ unread: next });
}

/** Opening a session is reading it, however it opens (a tap, back, a link, a notification): its mark goes. */
export function opened(id) {
    if (id !== null && isUnread(id)) {
        setUnread(id, false);
    }
}

opened(store.state.conversationId);

export function routeConversation() {
    const match = /^\/s\/(\d+)/.exec(location.pathname);

    return match ? Number(match[1]) : null;
}

/** What the route's history entry keeps of the route it was opened over (`navigate`'s `over`), or null. */
export function routeOver() {
    return routeState("over") ?? null;
}

/**
 * The session the list, the rail, and the tabs mark as open: the one in the session's place, or, for a route opened over
 * another as a board is (PiP's conversation), the one under it, as under Running now. Null for none (home).
 */
export const openId = (state = store.state) =>
    state.over === null ? state.conversationId : state.over.id;

/**
 * The session's Reply quote stays while that session stays open (`openId`): under a route opened over it (PiP's board,
 * whose box has PiP's quote) and back from there. Going to another session drops it.
 */
export const keptReply = (state, id, over) =>
    (over === null ? id : over.id) === openId(state) ? { replyQuotes: state.replyQuotes } : {};

/**
 * Fresh people state for a conversation: no one known yet, and how far this browser has read its chat. A function
 * declaration, not a const: the store's initial state calls it before this line runs, with `reads` given.
 */
export function peopleFor(id, reads = store.state.chatReads) {
    return {
        chat: [],
        presence: [],
        notes: null,
        chatQuote: null,
        replyQuotes: [],
        chatRead: id === null ? 0 : (reads[id] ?? 0),
    };
}

/** Number the recent sidebar's shortcuts, pins and ordinary roots. The launcher also searches quiet children. */
export function workspaceOrder(state = store.state) {
    const { sessions, pinned, workspace, workspaces, appearance } = state;
    const open = openId(state);

    if (
        ordered.sessions !== sessions ||
        ordered.pinned !== pinned ||
        ordered.open !== open ||
        ordered.workspace !== workspace ||
        ordered.workspaces !== workspaces ||
        ordered.appearance !== appearance
    ) {
        // Families of these only, as in the sidebar.
        const here = sessions.every(inWorkspace.test)
            ? sessions
            : sessions.filter(inWorkspace.test);
        const { shortcuts, roots } = recentRows(
            here.filter((s) => !s.archived),
            familyIndex(here),
            pinned,
            open,
        );
        const byId = new Map(roots.map((s) => [s.id, s]));
        const pins = new Set(pinned);

        ordered = {
            sessions,
            pinned,
            open,
            workspace,
            workspaces,
            appearance,
            order: Object.freeze([
                ...shortcuts,
                ...pinned.map((id) => byId.get(id)).filter(Boolean),
                ...roots.filter((s) => !pins.has(s.id)),
            ]),
        };
    }

    return ordered.order;
}

let ordered = {};

/** Whether the workspace the sidebar shows has a session: all have, until `workspaces.js` says otherwise. */
export const inWorkspace = { test: (_session) => true };

/**
 * Authoritative released-worktree state for session `id` (or a session list entry), combining the
 * open conversation view (which arrives ahead of the coalesced session list on live release) and
 * the session list (which can arrive ahead of a fresh or cached view on navigation or coalesced
 * updates).
 */
export function worktreeReleasedOf(target, state = store.state) {
    if (target == null) {
        return null;
    }

    const fromList = typeof target === "object";
    const id = fromList ? target.id : target;

    if (id == null) {
        return null;
    }

    const viewReleased =
        state.view.conversation?.id === id
            ? (state.view.conversation.worktreeReleased ?? null)
            : null;

    if (viewReleased !== null) {
        return viewReleased;
    }

    const entry = fromList ? target : state.sessions.find((session) => session.id === id);

    return entry?.worktreeReleased ?? null;
}
