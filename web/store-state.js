// The app's one state object (`store`), and what it starts with. Every module of the store imports it from here; none
// keeps a copy. `store.js` re-exports all of it.
import { routeState } from "./back.js";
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

const TAB_KEY = "pocket.tab";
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

export const TAB = sessionStorage.getItem(TAB_KEY) ?? uid();

sessionStorage.setItem(TAB_KEY, TAB);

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
    peerWorkers: [],
    authors: {},
    linkedPeers: {},
    reactions: {},
    pins: [],
    turns: { on: false, asks: [] },
    decisions: {},
    plan: { on: false },
    delegationPlans: [],
    schedules: [],
    goal: null,
    watch: null,
    branch: null,
    workspaceRead: null,
    workspaceWrite: null,
    workspaceUnavailable: null,
    steerBlocked: null,
    uploads: null,
    subagentsHeld: null,
    linkedReportsHeld: null,
    held: [],
});

/**
 * The connection's `connect` and `reconnectNow`, which `store.js` keeps with the event stream. The modules split out of
 * it call them through here, since they cannot import `store.js` back; `store.js` sets them as it loads.
 */
export const transport = { connect() {}, reconnectNow() {} };

/**
 * Whether `path` is a workspace address (`ssh://host/path`, `gondolin://...`), matching `workspaceScheme` in
 * `src/server/paths.ts` (a scheme of at least two characters followed by `://`).
 */
export const isWorkspaceUri = (path) =>
    typeof path === "string" && /^[a-z][a-z0-9+.-]+:\/\//i.test(path);

/** Whether the active session view is a remote workspace URI. */
export const isRemoteWorkspace = (state = store.state) =>
    isWorkspaceUri(state.view.agent?.cwd) || isWorkspaceUri(state.view.conversation?.cwd);

/** Per-client read-only capability summary for the active remote room, or null. */
export const remoteWorkspaceRead = (state = store.state) =>
    isRemoteWorkspace(state) ? (state.view.workspaceRead ?? null) : null;

/** Per-client operation-scoped remote write capabilities + generation, or null. */
export const remoteWorkspaceWrite = (state = store.state) =>
    isRemoteWorkspace(state) ? (state.view.workspaceWrite ?? null) : null;

/** Current opaque machine/provider generation for a remote workspace, or `""`. */
export const remoteWorkspaceGeneration = (state = store.state) =>
    isRemoteWorkspace(state) ? (state.view.workspaceWrite?.generation ?? "") : "";

/** Whether blanket local-style workspace writes (download, reveal, create/track branch) are allowed here. */
export const workspaceWritable = (state = store.state) =>
    !isRemoteWorkspace(state) || state.view.workspaceRead?.write === true;

/** Whether reverting a single changed file is available on this room. */
export const canRevertWorkspaceChange = (state = store.state) =>
    isRemoteWorkspace(state)
        ? Boolean(state.view.workspaceRead?.changes && state.view.workspaceWrite?.revertChange)
        : true;

/** Whether switching to an existing local branch is available on this room. */
export const canSwitchLocalBranch = (state = store.state) =>
    isRemoteWorkspace(state)
        ? Boolean(
              state.view.workspaceRead?.branches && state.view.workspaceWrite?.switchLocalBranch,
          )
        : true;

/** Whether creating a new branch or tracking a remote branch is available on this room (local only). */
export const canCreateOrTrackBranch = (state = store.state) => !isRemoteWorkspace(state);

/** Whether explicit owner-only remote file upload into this session's private folder is available. */
export const canUploadRemoteFile = (state = store.state) =>
    isRemoteWorkspace(state) &&
    Boolean(state.view.workspaceRead?.files && state.view.workspaceWrite?.uploadFile);

/** Extract the machine/authority label of a workspace URI (`ssh://dev/srv/app` -> `dev`), or `""`. */
export function remoteWorkspaceMachine(cwd) {
    if (!isWorkspaceUri(cwd)) {
        return "";
    }

    const match = /^[a-z][a-z0-9+.-]+:\/\/([^/]+)\//i.exec(cwd);

    return match ? match[1] : "";
}

/** Extract the POSIX path component of a workspace URI (`ssh://id/a/b` -> `/a/b`), or `""`. */
export function remoteWorkspacePath(cwd) {
    if (!isWorkspaceUri(cwd)) {
        return "";
    }

    const match = /^[a-z][a-z0-9+.-]+:\/\/[^/]+(\/.*)$/i.exec(cwd);

    return match ? match[1] : "";
}

/**
 * Convert a git-repo-relative `filePath` (under `repoRoot`) into a session-relative path for a
 * remote workspace `cwd` without exposing absolute host/remote paths.
 */
export function remoteRelativePath(repoRoot, cwd, filePath) {
    const cleanFile = String(filePath ?? "").replace(/^\/+/, "");
    const sessionPath = remoteWorkspacePath(cwd).replace(/\/+$/, "");
    const cleanRepo = String(repoRoot ?? "").replace(/\/+$/, "");

    if (!sessionPath || !cleanRepo || sessionPath === cleanRepo) {
        return cleanFile;
    }

    const combined = `${cleanRepo}/${cleanFile}`;

    if (combined.startsWith(`${sessionPath}/`)) {
        return combined.slice(sessionPath.length + 1);
    }

    return cleanFile;
}

/**
 * Clear in-memory browser caches for files, folders, changes, and diffs. Pass a conversation id to
 * drop one room's caches, or omit it to drop every room (on sign-out, grant/role change, or link switch).
 */
export function clearWorkspaceReadCaches(conversationId = null) {
    if (typeof dispatchEvent === "function" && typeof CustomEvent === "function") {
        dispatchEvent(new CustomEvent("pocket:workspaceClear", { detail: { conversationId } }));
    }
}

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
        /**
         * When this person looked at sessions on any of their devices, by id, on the server's clock: what the server
         * sends (`seen`), which `seen.js` takes into `peekSeen` when it is later.
         */
        seenRemote: {},
        /** False until the server's first session list arrives: an empty list until then means "not here yet". */
        sessionsLoaded: false,
        /** Sessions on their way into the archive (true) or out of it (false), by id, until the list catches up (`sessions.js`). */
        moving: {},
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
        /** Counts changes to what extensions' browser modules add (`extension-ui.js`), so what shows them draws again. */
        extensionsRev: 0,
        /** Counts the lists of files for @ mentions that arrived; the lists themselves are kept in `files.js`. */
        filesLoaded: 0,
        /** `!` commands this tab started that have no entry yet: `{ taskId, command, conversationId, at }`. */
        pendingShells: [],
        /** The session's browser page as the server last told: address, title, loading, size (`browser.js`). */
        browser: null,
        /** The Browser panel shows. Kept for each session, like the other panels' (`panel-layout.js`). */
        browserOpen: false,
        /** The Files tile shows (`files-panel.js`); kept for each session, like the browser's. */
        filesOpen: false,
        /** The Files tile's tab: `files` or `changes`. */
        filesTab: "files",
        /** The last file asked to open in the Files tile: `{ path, line, n }`, `n` telling requests apart. */
        filesTarget: null,
        /** When someone last asked for the Files tile, and for which tab: `{ tab, at }`. */
        filesAsk: null,
        /** The People panel shows beside the conversation on wide screens; kept for each session, like the browser's. */
        peopleOpen: false,
        /** The last request to show the People panel: which tab and chat message, and a count that tells requests apart. */
        peopleAsk: { tab: null, highlight: null, n: 0 },
        /** This person's PiP, as the server last told (`{ id, busy, endedAt }`); null when they have none yet. */
        pip: null,
        /** Each provider's usage left, from its last response: `{ at, providers }`, for the owner only (`usage.js`). */
        usage: null,
        /** The PiP panel shows; kept per tab, like the browser's, so the reload after a live edit keeps it. */
        pipOpen: sessionStorage.getItem("pocket.pip") === "1",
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

        this.state = { ...this.state, ...change };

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
    const { sessions, pinned } = state;
    const open = openId(state);

    if (ordered.sessions !== sessions || ordered.pinned !== pinned || ordered.open !== open) {
        const { shortcuts, roots } = recentRows(
            sessions.filter((s) => !s.archived),
            familyIndex(sessions),
            pinned,
            open,
        );
        const byId = new Map(roots.map((s) => [s.id, s]));
        const pins = new Set(pinned);

        ordered = {
            sessions,
            pinned,
            open,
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
