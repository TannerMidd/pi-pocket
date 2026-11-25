// App state, the server connection, and API calls. Components read `store.state` and re-render on `store.subscribe`.
import { onRoute, popRoute, pushRoute, routeState, routeUnder } from "./back.js";
import { hostCan, onPageVisibility, pageVisible } from "./host.js";
import { familyIndex, recentRows } from "./session-tree.js";
import { familyPath, newFamilyVisit, restoreFamilyOpener, routeFamily } from "./family-route.js";
import { liveMessage } from "./live.js";
import { fitClock, moment } from "./clock.js";
import { fingerprint } from "./text-hash.js";
import * as disk from "./session-cache.js";
import { personStorage } from "./person-storage.js";
import { notesDrafts } from "./notes-drafts.js";
import {
    keptLayout,
    layoutOf,
    layoutPairs,
    layoutPatch,
    legacyLayout,
    LEGACY_KEYS,
    NO_LAYOUT,
    remember,
    sameLayout,
} from "./panel-layout.js";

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
const CHAT_READ_PREFIX = "pocket.chatRead.";

/**
 * Every session's read time, by id, from local storage. Read once at load and kept in the store (`chatReads`): the list
 * asks for each row as it draws, and storage is slow to ask.
 */
function readChatReads() {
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

const TAB = sessionStorage.getItem(TAB_KEY) ?? uid();

sessionStorage.setItem(TAB_KEY, TAB);

const emptyView = () => ({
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
    watch: null,
    branch: null,
    subagentsHeld: null,
    held: [],
});

// ─── Each session's panel ──────────────────────────────────────────────────────────

/**
 * Where the panel each session shows is kept (`panel-layout.js`), as `[id, layout]` pairs, the one shown longest ago
 * first: the tab's in `sessionStorage`, with whose they are, and the device's in `personStorage`, for a tab that never
 * showed the session. Another account in this browser sees neither. They are small: ids and panel names.
 */
const TAB_LAYOUTS = "pocket.layouts";
const DEVICE_LAYOUTS = "layouts";

const layoutPerson = () => store.state.me?.id ?? null;

function tabLayouts() {
    try {
        const kept = JSON.parse(sessionStorage.getItem(TAB_LAYOUTS));

        return kept?.person === layoutPerson() ? layoutPairs(kept.pairs) : [];
    } catch {
        return [];
    }
}

function deviceLayouts() {
    try {
        return layoutPairs(JSON.parse(personStorage.get(DEVICE_LAYOUTS)));
    } catch {
        return [];
    }
}

/** Set at sign-out, in this tab or another: the device keeps no more layouts (`pocket:signedOut`). */
let layoutsStopped = false;

/** Whether `id` keeps a layout: a session does; home and PiP's conversation, open as a board, do not. */
const keepsLayout = (id, state = store.state) => id !== null && id !== state.pip?.id;

/**
 * The panel `id` showed when it was left: in this tab, else on this device, else none. An extension's panel shows only
 * while the server lists its module: one turned off since is kept for when it comes back.
 */
function layoutFor(id) {
    if (!keepsLayout(id) || layoutPerson() === null) {
        return NO_LAYOUT;
    }

    const kept =
        keptLayout(tabLayouts(), id) ?? (layoutsStopped ? null : keptLayout(deviceLayouts(), id));
    const listed = store.state.server?.ui;

    if (
        kept === null ||
        (kept.panel === "ext" &&
            Array.isArray(listed) &&
            !listed.some((each) => each.module === kept.ext.module))
    ) {
        return NO_LAYOUT;
    }

    return kept;
}

/** Keep the panel `id` shows now, for this tab and the device: the device keeps only a panel, not "none". */
function keepLayout(id, layout) {
    const person = layoutPerson();

    if (person === null) {
        return;
    }

    const pairs = remember(tabLayouts(), id, layout);

    try {
        sessionStorage.setItem(TAB_LAYOUTS, JSON.stringify({ person, pairs }));
    } catch {
        // Storage full or refused: the session shows no panel next time.
    }

    if (!layoutsStopped) {
        const device = remember(deviceLayouts(), id, layout, { keepNone: false });

        personStorage.set(DEVICE_LAYOUTS, device.length === 0 ? null : JSON.stringify(device));
    }
}

/**
 * The panel the page shows once it knows who is signed in. A tab that kept one panel for every session (before layouts
 * were a session's) gives it to the session it shows, once.
 */
function firstLayout() {
    const id = store.state.conversationId;
    const legacy = legacyLayout((key) => sessionStorage.getItem(key));

    for (const key of LEGACY_KEYS) {
        sessionStorage.removeItem(key);
    }

    if (legacy !== null && id !== null && keptLayout(tabLayouts(), id) === null) {
        keepLayout(id, legacy);
    }

    return layoutFor(id);
}

/**
 * PiP's id comes with the connection, after the first layout: a panel kept for its conversation before then (the old
 * global panel handed over on a PiP board) is dropped, and does not show on it.
 */
function pipLayout(pip) {
    const id = pip?.id;

    if (id === undefined || id === store.state.pip?.id || layoutPerson() === null) {
        return {};
    }

    keepLayout(id, NO_LAYOUT);

    return id === store.state.conversationId ? layoutPatch(NO_LAYOUT) : {};
}

/** The session and layout last kept: a change to either keeps the layout again. */
let layoutShown = { id: null, layout: NO_LAYOUT };

// A panel opened or closed is kept for the session at once, so a reload or a visit later shows it again. Going to another
// session shows the layout kept for it; one opened on the way there (a chat docked as People) is kept too. PiP's
// conversation keeps none: opened again (as a board), it shows PiP, not a panel left over it.
function followLayout(state) {
    const id = state.conversationId;
    const layout = layoutOf(state);

    if (id === layoutShown.id && sameLayout(layout, layoutShown.layout)) {
        return;
    }

    const moved = id !== layoutShown.id;

    layoutShown = { id, layout };

    if (keepsLayout(id, state) && !state.missing && !(moved && sameLayout(layout, layoutFor(id)))) {
        keepLayout(id, layout);
    }
}

addEventListener("pocket:signedOut", () => {
    layoutsStopped = true;

    personStorage.set(DEVICE_LAYOUTS, null);

    try {
        sessionStorage.removeItem(TAB_LAYOUTS);
    } catch {
        // Refused: it is another person's to read no more.
    }
});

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
         * When this person looked at each session on their devices, by id: what the server sends (`seen`), which
         * `seen.js` merges into `peekSeen`. The server's clock, like `endedAt`.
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
        /** The conversation whose subagents bar shows a row for each subagent (`subagents.js`); null for none. */
        subagentsOpen: null,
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
        reconnectNow();
    },
};

// ─── Marked-unread sessions (this browser) ──────────────────────────────────────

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
function opened(id) {
    if (id !== null && isUnread(id)) {
        setUnread(id, false);
    }
}

opened(store.state.conversationId);

function routeConversation() {
    const match = /^\/s\/(\d+)/.exec(location.pathname);

    return match ? Number(match[1]) : null;
}

/** What the route's history entry keeps of the route it was opened over (`navigate`'s `over`), or null. */
function routeOver() {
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
const keptReply = (state, id, over) =>
    (over === null ? id : over.id) === openId(state) ? { replyQuotes: state.replyQuotes } : {};

// ─── People: presence, typing, and the side chat ───────────────────────────────────

const CHAT_LIMIT = 500;

/**
 * Fresh people state for a conversation: no one known yet, and how far this browser has read its chat. A function
 * declaration, not a const: the store's initial state calls it before this line runs, with `reads` given.
 */
function peopleFor(id, reads = store.state.chatReads) {
    return {
        chat: [],
        presence: [],
        notes: null,
        chatQuote: null,
        replyQuotes: [],
        chatRead: id === null ? 0 : (reads[id] ?? 0),
    };
}

// Another tab of this browser read a chat (or the storage was cleared): the list's marks follow.
addEventListener("storage", (event) => {
    if (event.key === null || event.key.startsWith(CHAT_READ_PREFIX)) {
        setChanged({ chatReads: kept(store.state.chatReads, readChatReads()) });
    }
});

/** Someone else chatted in a session after this browser last read its chat. */
export function sessionUnread(session, state = store.state) {
    const read =
        session.id === state.conversationId ? state.chatRead : (state.chatReads[session.id] ?? 0);

    return session.chatAt !== undefined && session.chatBy !== state.me?.id && session.chatAt > read;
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

/** Server features the web app may use. `collab` 2 adds roles, take turns, reactions, pins, notes, mentions, push. */
export const collab = () => (store.state.server?.collab ?? 0) >= 2;
/** Viewers read and chat; they never steer Pi. */
export const canSteer = () => store.state.me?.role !== "viewer";

/**
 * Whether this person may turn take turns on or off here, as the server decides: anyone who steers while it is off; the
 * driver, the owner, or anyone when nobody drives or the driver has left, while it is on.
 */
export function canToggleTurns() {
    const { me, presence, view } = store.state;
    const turns = view.turns;

    return (
        canSteer() &&
        (!turns?.on ||
            turns.driver === me?.id ||
            me?.role === "owner" ||
            !turns.driver ||
            !presence.some((person) => person.id === turns.driver))
    );
}

/** People invited to one session cannot start sessions or invite others. */
export const scoped = () => Array.isArray(store.state.me?.sessions);

/** The notices that announce chat messages, here or a mention elsewhere, by id: their session's. Reading its chat takes them down. */
const chatNotices = new Map();

// Read from storage: another tab's read counts before its event arrives.
export function chatReadStored(id) {
    return Number(localStorage.getItem(CHAT_READ_PREFIX + id)) || 0;
}

export function setChatReadAt(id, at) {
    if (at > 0) {
        localStorage.setItem(CHAT_READ_PREFIX + id, String(at));
    } else {
        localStorage.removeItem(CHAT_READ_PREFIX + id);
    }

    store.set((state) => {
        const chatReads = { ...state.chatReads };

        if (at > 0) {
            chatReads[id] = at;
        } else {
            delete chatReads[id];
        }

        return { chatReads, ...(id === state.conversationId ? { chatRead: at } : {}) };
    });
}

/** Everything in the chat counts as read: called while the chat is open. */
export function markChatRead() {
    const { chat, chatRead, conversationId } = store.state;

    for (const [id, conversation] of chatNotices) {
        if (conversation === conversationId) {
            dismiss(id);
            chatNotices.delete(id);
        }
    }

    const last = chat.at(-1)?.at ?? 0;

    if (last <= chatRead || conversationId === null) {
        return;
    }

    setChatReadAt(conversationId, last);
}

function applyChat(data) {
    const state = store.state;

    if (data.conversationId !== state.conversationId) {
        return;
    }

    const known = new Set(data.full ? [] : state.chat.map((message) => message.id));
    const added = data.messages.filter((message) => !known.has(message.id));

    store.set({ chat: (data.full ? data.messages : [...state.chat, ...added]).slice(-CHAT_LIMIT) });

    // The People panel stays open for long: on its Pinned or Notes tab, new messages still count and show a notice.
    if (chatLogs > 0) {
        markChatRead();

        return;
    }

    // A full list comes on connect: only live messages from others pop up.
    const fresh = data.full
        ? []
        : added.filter((message) => message.userId !== state.me?.id && message.kind !== "event");

    if (fresh.length === 0) {
        return;
    }

    const open = () => openSheet({ type: "chat" });
    const announce = (message) =>
        chatNotices.set(notify("info", message, open), store.state.conversationId);

    if (fresh.length > 1) {
        return announce(`${fresh.length} new chat messages`);
    }

    const [message] = fresh;
    const name = state.users.find((user) => user.id === message.userId)?.name ?? message.name;
    const text = message.text.replace(/\s+/g, " ");
    const mentioned = message.mentions?.includes(state.me?.id);

    announce(
        `${name}${mentioned ? " mentioned you" : ""}: ${text.length > 120 ? `${text.slice(0, 119)}…` : text}`,
    );
}

let typingSent = { where: null, at: 0, conversationId: null };

/** Tell others this person is typing ("chat" or "pi") or stopped (null). Renewed at most every few seconds. */
export function typing(where) {
    const id = store.state.conversationId;

    if (!store.state.server?.chat || id === null) {
        return;
    }

    const now = Date.now();
    const same = typingSent.conversationId === id && typingSent.where === where;

    if (same && (where === null || now - typingSent.at < 3000)) {
        return;
    }

    typingSent = { where, at: now, conversationId: id };
    api(`c/${id}/typing`, { where }).catch(() => {});
}

class ApiError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const NETWORK_ERROR_MESSAGE = "Cannot reach the server — check your connection and try again.";

/** Whether a thrown error is a raw browser network failure rather than an API or abort error. */
function isNetworkError(error) {
    if (error?.name === "AbortError") {
        return false;
    }

    return /^(Failed to fetch|Load failed|NetworkError)/i.test(error?.message ?? "");
}

/** Call the server's API: a GET without `body`, a POST with one, or `options.method`; `options.signal` stops it. */
export async function api(path, body, options = {}) {
    if (changingAccount) {
        throw new ApiError(401, "The account changed. Reload Pi Pocket.");
    }

    const init = {
        method: body === undefined && !options.method ? "GET" : (options.method ?? "POST"),
        headers: { "X-Pocket": "1" },
        ...(options.signal ? { signal: options.signal } : {}),
    };

    if (body !== undefined) {
        if (body instanceof Blob) {
            init.body = body;
            init.headers["content-type"] = body.type || "application/octet-stream";
        } else {
            init.body = JSON.stringify(body);
            init.headers["content-type"] = "application/json";
        }
    }

    let response;

    try {
        response = await fetch(`/api/${path}`, init);
    } catch (error) {
        if (isNetworkError(error)) {
            throw new ApiError(0, NETWORK_ERROR_MESSAGE);
        }

        throw error;
    }

    const text = await response.text();
    let data;

    try {
        data = text ? JSON.parse(text) : {};
    } catch {
        const looksHtml = /^\s*<(?:!doctype|html)\b/i.test(text);

        data = {
            error: looksHtml
                ? response.status === 524 || response.status === 504
                    ? `Request timed out (HTTP ${response.status}). The server may still be finishing in the background.`
                    : `Proxy or server error (HTTP ${response.status}).`
                : text,
        };
    }

    if (!response.ok) {
        throw new ApiError(response.status, data.error ?? `HTTP ${response.status}`);
    }

    return data;
}

let nextNotice = 1;
/** Each notice's countdown, by id: what is left of it, and its timer while it runs. */
const countdowns = new Map();

/**
 * Show a short notice, and return its id. With `action`, tapping it runs the action as well as dismissing it. It stays longer when it
 * offers something (an Undo) or says what went wrong, and its countdown holds while a pointer or the focus is on it.
 */
export function notify(level, message, action) {
    const id = nextNotice++;
    const life = level === "error" ? 9000 : action ? 7000 : 4500;

    store.set((state) => ({
        notices: [...state.notices, { id, level, message, action, life }].slice(-4),
    }));
    countdowns.set(id, {
        left: life,
        since: Date.now(),
        timer: setTimeout(() => dismiss(id), life),
    });

    return id;
}

/** Hold a notice's countdown (`held`), or let it go on with what was left. */
export function holdNotice(id, held) {
    const countdown = countdowns.get(id);

    if (!countdown || held === (countdown.timer === null)) {
        return;
    }

    if (held) {
        clearTimeout(countdown.timer);
        countdown.timer = null;
        countdown.left -= Date.now() - countdown.since;
    } else {
        countdown.since = Date.now();
        countdown.timer = setTimeout(() => dismiss(id), Math.max(countdown.left, 1000));
    }
}

export function dismiss(id) {
    clearTimeout(countdowns.get(id)?.timer);
    countdowns.delete(id);
    chatNotices.delete(id);
    store.set((state) => ({ notices: state.notices.filter((notice) => notice.id !== id) }));
}

/** Run an action and show its error, if any, as a notice. */
export async function attempt(action) {
    try {
        return await action();
    } catch (error) {
        notify(
            "error",
            isNetworkError(error) ? NETWORK_ERROR_MESSAGE : (error.message ?? String(error)),
        );

        return undefined;
    }
}

const PERSON_KEY = "pocket.person";
const SIGNED_OUT_KEY = "pocket.signedOut";
// Also works when this browser blocks localStorage. No saved content travels on this channel.
const accountChannel =
    typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("pocket.account");
let changingAccount = false;
let signingOut = false;
let accountGeneration = 0;
let source;

/**
 * Drop the old document's in-memory composers and requests before loading the cookie's current account: this page
 * again, or `to` (sign-out goes to the app's start).
 */
function reloadAccount(to) {
    // A late answer must not reload the still-valid cookie while sign-out is under way.
    if (changingAccount || signingOut) {
        return;
    }

    changingAccount = true;
    personStorage.identify(null);
    notesDrafts.clear();
    waitingInserts = [];
    source?.close();
    store.set({
        me: null,
        composerInsert: null,
        auth: null,
        pip: null,
        usage: null,
        pipOpen: false,
    });

    if (to === undefined) {
        location.reload();
    } else {
        location.href = to;
    }
}

function accountChanged(person, signedOut = false) {
    const known = store.state.me !== undefined;

    // A new tab announcing the same person does not invalidate this tab's requests or stream reconnect.
    // During startup, every signal still invalidates answers already on their way.
    if (!signedOut && known && (store.state.me?.id ?? null) === person) {
        return;
    }

    accountGeneration++;

    if (signedOut || known) {
        reloadAccount();
    }
}

// The early sign-out signal only stops the device cache (below): a reload then would still find the old cookie.
// The person key changes once the server ends the sign-in.
addEventListener("storage", (event) => {
    if (event.key === PERSON_KEY) {
        accountChanged(event.newValue || null);
    }
});
accountChannel?.addEventListener("message", (event) => {
    accountChanged(event.data.person, event.data.signedOut);
});

/** Authenticate storage before any component can read a draft. A changed identity needs a fresh document. */
function acceptPerson(user, generation) {
    if (generation !== accountGeneration) {
        reloadAccount();

        return false;
    }

    if (changingAccount) {
        return false;
    }

    const person = user?.id ?? null;

    if (store.state.me !== undefined && (store.state.me?.id ?? null) !== person) {
        reloadAccount();

        return false;
    }

    personStorage.identify(person);

    try {
        localStorage.setItem(PERSON_KEY, person ?? "");
    } catch {
        // Blocked storage sends no storage event, so the channel resets the other open tabs. A storage event comes only
        // for a new person: a tab of the same person must not make the others that are still starting reload.
        if (store.state.me === undefined) {
            accountChannel?.postMessage({ person });
        }
    }

    return true;
}

/** End this browser's sign-in, erase saved local content, and tell the other open tabs. */
export function signOut() {
    return attempt(async () => {
        signingOut = true;
        accountGeneration++;
        // What this browser kept of this person's sessions goes with their sign-in, and nothing saves it again: not a save
        // of this tab still to come, nor one of the other tabs, which hear of it through the storage event.
        deviceCacheStopped = true;
        dispatchEvent(new Event("pocket:signedOut"));

        try {
            localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()));
        } catch {
            // Storage refused: the other tabs find out at their next request.
        }

        try {
            await disk.clear().catch(() => {});
            await api("logout", {});
            personStorage.clear();

            // Already visible notifications are local; the server has revoked future deliveries.
            try {
                const worker = await navigator.serviceWorker?.getRegistration();

                for (const notice of (await worker?.getNotifications()) ?? []) {
                    notice.close();
                }
            } catch {
                // Local notification settings must not prevent sign-out.
            }
        } finally {
            signingOut = false;
        }

        try {
            localStorage.setItem(PERSON_KEY, "");
        } catch {
            // Clearing storage and changing the cookie must not depend on a successful storage write.
        }

        accountChannel?.postMessage({ person: null, signedOut: true });
        reloadAccount("/");
    });
}

// ─── Sessions this tab keeps, to show again at once ─────────────────────────────────────────────────────────────────

/**
 * What the sessions this tab keeps in its memory may take in all, as the length of their JSON: once parsed they take
 * about 1.6 times that (measured on real sessions), so about 25 MB. However many sessions that is: 26 real ones took
 * 7.5 MB. The device keeps more (`DEVICE_CHARS`): a session that went from memory loads from there in a moment.
 */
const KEPT_CHARS = 16_000_000;
/**
 * What the sessions this browser keeps on the device (`session-cache.js`, IndexedDB) may take in all, as the length of
 * their JSON: about 100 MB. Shared by every tab of the browser; the sessions used longest ago go first.
 */
const DEVICE_CHARS = 100_000_000;

/**
 * The views of sessions this tab left, by conversation id, least recently shown first: `{ view, size, place, seen }`,
 * with `size` as `keptSize` measures it (undefined until the next `trimKept`), `place` where the reader was
 * (`transcriptPlace`), and `seen` the session as the list showed it then (`seenOf`).
 */
const keptViews = new Map();
/** Each entry's JSON length, measured once: an entry does not change (a new one replaces it). */
const entrySizes = new WeakMap();
let trimming;
/** Sessions kept in memory since the last `settleKept`, to save on the device too. */
const unsaved = new Set();
/** The session whose view the server sent since the tab showed it: what the tab keeps of it then is up to date. */
let synced = null;
/** What the list showed of the session the tab shows, when the tab kept its view (`seen`): still so until it is synced. */
let shownSeen = null;

/**
 * Whether a view can be kept: one the code that runs on the server now sent whole. A light entry (`partial`) would have
 * to come again, and one another build of the server sent may differ from what this one sends (`build`).
 */
function keepable(view) {
    return (
        view.conversation != null &&
        view.build != null &&
        view.build === store.state.server?.build &&
        loadedFrom(view) < view.order.length &&
        ![...view.entries.values()].some((entry) => entry.partial)
    );
}

/**
 * A view as it is kept: its newest entries (one whose earlier messages were all loaded, as Find does, keeps the ones it
 * opens with), where the reader was in it, as far up as its rows are kept, and the session as the list shows it.
 */
function keptRecord(view) {
    const id = view.conversation.id;
    const { transcriptFrom, transcriptPlace } = store.state;
    const kept = newestOf(view);

    return {
        view: kept,
        size: undefined,
        place:
            transcriptPlace === null ||
            (transcriptFrom !== null && !kept.entries.has(transcriptFrom))
                ? null
                : { ...transcriptPlace, from: transcriptFrom },
        // As the list shows it now, if the view is up to date; else as it was when the tab kept what it shows.
        seen: synced === id ? seenOf(id) : shownSeen,
    };
}

/** Whether the session `id` shows with a view the server sent since: not one this tab kept, which may be old. */
export const viewSynced = (id) => synced === id && store.state.view.conversation?.id === id;

/** Keep the view of the session this tab leaves, to show it again at once (`keptView`), here and on the device. */
function keepView(view) {
    const id = view.conversation?.id;

    if (id === undefined) {
        return;
    }

    keptViews.delete(id);

    if (!keepable(view)) {
        return;
    }

    keptViews.set(id, keptRecord(view));
    unsaved.add(id);
    // Measured and saved after the switch has drawn: not in the tap's time. A switch does not put off one already
    // planned, so quick switches one after another still trim what is kept.
    trimming ??= setTimeout(() => {
        trimming = undefined;
        settleKept();
    }, 500);
}

function settleKept() {
    // Saved first: what goes from memory may stay on the device, which has more room.
    for (const id of unsaved) {
        const kept = keptViews.get(id);

        if (kept !== undefined) {
            void saveToDevice(kept);
        }
    }

    unsaved.clear();
    trimKept();
}

/** Drop the views kept longest without a visit until what is kept fits in `KEPT_CHARS`. */
function trimKept() {
    let total = 0;

    for (const kept of keptViews.values()) {
        kept.size ??= keptSize(kept.view);
        total += kept.size;
    }

    for (const [oldest, kept] of keptViews) {
        if (total <= KEPT_CHARS) {
            break;
        }

        keptViews.delete(oldest);
        total -= kept.size;
    }
}

/** What a kept view takes, as JSON: its entries, its order's ids, and the rest of the view (authors grows with it). */
function keptSize(view) {
    const { entries, order, ...rest } = view;
    let size = order.length * 8 + JSON.stringify(rest).length;

    for (const entry of entries.values()) {
        let each = entrySizes.get(entry);

        if (each === undefined) {
            each = JSON.stringify(entry).length;
            entrySizes.set(entry, each);
        }

        size += each;
    }

    return size;
}

/** Entries a view keeps when it is left: at most this many of the newest, which is still more than it opens with. */
const KEPT_PER_SESSION = 1500;

/** The view with only its newest entries (`KEPT_PER_SESSION`), or as it is when it has no more. */
function newestOf(view) {
    if (view.entries.size <= KEPT_PER_SESSION) {
        return view;
    }

    const entries = new Map();

    for (const id of view.order.slice(-KEPT_PER_SESSION)) {
        const entry = view.entries.get(id);

        if (entry !== undefined) {
            entries.set(id, entry);
        }
    }

    return { ...view, entries };
}

/**
 * Forget every view this tab kept, here and on the device, and keep the one it shows from being kept or named (`build`
 * null, as for a view mixed from two builds): this person's access changed (a role, the sessions shared with them),
 * another person signed in, the server runs other code, or a session left the list. Until the server answers again, a
 * kept view could show what they may no longer see.
 */
function forgetKept() {
    keptViews.clear();
    unsaved.clear();
    lastSaved = null;
    // A read ahead from the device that is under way keeps nothing it read before this.
    warmedFor = null;
    void disk.clear().catch(() => {});

    const { view } = store.state;

    if (view.build != null) {
        store.set({ view: { ...view, build: null } });
    }
}

// ─── Sessions kept on the device ───────────────────────────────────────────────────────────────────────────────────

/**
 * Who is signed in, and this server's build, as the page carries them (`serveApp`): `{ user, build }`, the same shape
 * `hello` sends, so a session the device kept can be checked (`usable`) before `/api/me` answers. Null when the page
 * names neither, as for a signed-out request.
 */
function knownFromPage() {
    const text = document.getElementById("pocket-known")?.textContent;

    if (!text) {
        return null;
    }

    try {
        const known = JSON.parse(text);

        return known?.user?.id && typeof known.build === "string" ? known : null;
    } catch {
        return null;
    }
}

/**
 * Whether this browser keeps sessions on the device: the server allows it (`PI_POCKET_SESSION_CACHE`), and it can.
 * Before `/api/me` answers, the page saying who is signed in (`knownFromPage`) says the server allows it: a server
 * that does not sends no such page, and what it kept is checked again once the answer comes.
 */
const onDevice = () =>
    !deviceCacheStopped &&
    (store.state.server?.deviceCache === true ||
        (store.state.me === undefined && store.state.server == null && knownFromPage() !== null)) &&
    typeof indexedDB !== "undefined";

/** Set at sign-out, in this tab or another: the device keeps nothing more. */
let deviceCacheStopped = false;

addEventListener("storage", (event) => {
    if (event.key === SIGNED_OUT_KEY) {
        deviceCacheStopped = true;
        dispatchEvent(new Event("pocket:signedOut"));
    }
});

/**
 * Whose sessions these are, and what they may see: a person's id, role, and shared sessions. What the device kept for
 * another, or before this person's rights changed, is not shown.
 */
const ownerOf = (me) => fingerprint(JSON.stringify([me.id, me.role, me.sessions ?? null]));

/** The view the device last saved for the session shown, and where the reader was then: not saved again unchanged. */
let lastSaved = null;

/** Save a kept session on the device: `kept` as `keptRecord` makes it. A failure keeps nothing there, which is fine. */
async function saveToDevice(kept) {
    const me = store.state.me;

    if (!onDevice() || !me) {
        return;
    }

    kept.size ??= keptSize(kept.view);

    try {
        await disk.save(
            kept.view.conversation.id,
            { view: kept.view, place: kept.place, seen: kept.seen },
            { owner: ownerOf(me), build: kept.view.build, size: kept.size },
            DEVICE_CHARS,
        );
    } catch {
        // Storage full, refused, or closed: the next save tries again.
    }
}

/**
 * Save the session shown, once it settles: a reload, or a tab the system closed in the background, then opens it at once.
 * Only a whole view the server's build sent, and only when it or where the reader is changed since the last save.
 */
function saveShown() {
    const { view, transcriptPlace, conversationId } = store.state;

    if (
        !onDevice() ||
        view.conversation?.id !== conversationId ||
        !keepable(view) ||
        (lastSaved?.view === view && lastSaved.place === transcriptPlace)
    ) {
        return;
    }

    lastSaved = { view, place: transcriptPlace };
    void saveToDevice(keptRecord(view));
}

layoutShown = { id: store.state.conversationId, layout: layoutOf(store.state) };
store.subscribe(followLayout);

let savingShown;
let savedFor = null;

// A few seconds after the shown session last changed, and as the page goes to the background, where a phone may close it.
store.subscribe((state) => {
    if (state.view !== savedFor) {
        savedFor = state.view;
        clearTimeout(savingShown);
        savingShown = setTimeout(
            () =>
                typeof requestIdleCallback === "function"
                    ? requestIdleCallback(saveShown, { timeout: 2000 })
                    : saveShown(),
            3000,
        );
    }
});
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
        saveShown();
    } else if (store.state.connection === "closed" || source?.silent?.(1.5)) {
        // Back from the background: reconnect right away if closed or if a missed ping shows a dead stream.
        reconnectNow();
    }
});
window.addEventListener("online", () => {
    if (store.state.connection === "closed") {
        reconnectNow();
    }
});

/**
 * A session the device kept, as `keptView` gives one from memory, if it is this person's, from a server of this build,
 * and the session still shown: undefined otherwise. Only what the person may see now: one no longer shared with them is
 * not in their list, and the server says it is missing.
 */
async function deviceView(id) {
    return onDevice() && store.state.me ? adopt(id, await readDevice(id)) : undefined;
}

/** What the device kept of a session, unchecked (`adopt` checks it): undefined if nothing, or it cannot be read. */
function readDevice(id) {
    return typeof indexedDB === "undefined"
        ? Promise.resolve(undefined)
        : disk.read(id).catch(() => undefined);
}

/**
 * Whether what the device kept of session `id` may be used: this person's, with the same rights, of this build. Before
 * `/api/me` answers, the page's own word of who and which build (`knownFromPage`) stands in for the store's.
 */
function usable(found, id, { me, server } = store.state) {
    return (
        found !== undefined &&
        onDevice() &&
        me != null &&
        found.info.owner === ownerOf(me) &&
        found.info.build === server?.build &&
        found.record.view?.build === server.build &&
        found.record.view.conversation?.id === id
    );
}

/** A session the device kept (`readDevice`), as `deviceView` gives it, once it is checked. */
function adopt(id, found, identity = store.state) {
    if (
        !usable(found, id, identity) ||
        store.state.conversationId !== id ||
        store.state.view.conversation != null
    ) {
        return undefined;
    }

    keptViews.set(id, { ...found.record, size: found.info.size });

    return keptView(id);
}

/** Whose and which build's sessions `warmFromDevice` last read ahead, so it does so once for each. */
let warmedFor = null;

/**
 * Read ahead into memory the sessions the device kept that were used last, as many as memory keeps (`KEPT_CHARS`), one
 * at a time while the page is idle: after a reload, going to one of them shows it at once, as before the reload.
 */
async function warmFromDevice() {
    const { me, server } = store.state;

    if (!onDevice() || !me || !server?.build) {
        return;
    }

    const key = `${server.build}:${ownerOf(me)}`;

    if (warmedFor === key) {
        return;
    }

    warmedFor = key;

    let infos;

    try {
        infos = await disk.list();
    } catch {
        return;
    }

    // The ones used last that fit, then read oldest first: memory drops the one first in its order first.
    const chosen = [];
    let total = 0;

    for (const kept of keptViews.values()) {
        total += kept.size ?? 0;
    }

    // Only sessions the list has: one it no longer has is not this person's to see.
    const listed = new Set(store.state.sessions.map((session) => session.id));

    for (const info of infos
        .filter((each) => listed.has(each.id))
        .sort((a, b) => b.usedAt - a.usedAt)) {
        if (total + info.size > KEPT_CHARS) {
            break;
        }

        chosen.push(info);
        total += info.size;
    }

    const read = [];

    for (const info of chosen.reverse()) {
        await new Promise((resolve) =>
            typeof requestIdleCallback === "function"
                ? requestIdleCallback(resolve, { timeout: 1000 })
                : setTimeout(resolve, 50),
        );

        if (warmedFor !== key) {
            return;
        }

        let found;

        try {
            found = await disk.read(info.id, false);
        } catch {
            return;
        }

        if (usable(found, info.id)) {
            read.push([info.id, { ...found.record, size: found.info.size }]);
        }
    }

    // Forgotten meanwhile (`forgetKept`: a session no longer shared, another person): what was read stays out.
    if (warmedFor !== key || read.length === 0) {
        return;
    }

    // Before what the tab kept itself meanwhile, which is newer; never the one it shows.
    const own = [...keptViews];

    keptViews.clear();

    for (const [id, kept] of read) {
        if (id !== store.state.conversationId) {
            keptViews.set(id, kept);
        }
    }

    for (const [id, kept] of own) {
        keptViews.delete(id);
        keptViews.set(id, kept);
    }

    trimKept();
}

/** Drop what the device kept of one session (the server says it is missing, or it did not go on from what it had). */
function dropFromDevice(id) {
    if (typeof indexedDB !== "undefined") {
        void disk.drop((info) => info.id === id).catch(() => {});
    }
}

/** Drop what the device kept that this server cannot use: another person's, older rights, or another build's. */
function tidyDevice(me, server) {
    if (typeof indexedDB === "undefined") {
        return;
    }

    if (server?.deviceCache !== true || !me) {
        void disk.clear().catch(() => {});

        return;
    }

    const owner = ownerOf(me);

    void disk.drop((info) => info.owner !== owner || info.build !== server.build).catch(() => {});
}

/**
 * The session as the list shows it, as far as what its transcript shows goes: when it last moved up (a message, Pi
 * starting work), when its last run ended, and whether Pi works there now. Null when it is not in the list.
 */
function seenOf(id) {
    const session = store.state.sessions.find((each) => each.id === id);

    return session === undefined
        ? null
        : {
              updatedAt: session.updatedAt,
              endedAt: session.endedAt ?? null,
              busy: session.busy === true,
          };
}

/**
 * Whether a kept session waits behind the loading screen until the server's view of it comes: with Appearance's Wait
 * for updates, when the list says it changed since the tab left it (or Pi works there), and only on a connection that
 * is open, which brings that view soon. Otherwise the kept view shows at once, and what came since slides in.
 */
function holdsFor(kept) {
    if (kept?.seen == null || store.state.appearance?.waitForUpdates !== true) {
        return false;
    }

    const now = seenOf(kept.view.conversation.id);

    return (
        store.state.connection === "open" &&
        (now === null ||
            now.busy ||
            kept.seen.busy ||
            now.updatedAt !== kept.seen.updatedAt ||
            now.endedAt !== kept.seen.endedAt)
    );
}

/**
 * What the store shows for a session the tab goes to: the view it kept, taken out (it is kept again when the tab leaves),
 * and where the reader was in it; or an empty view. One held for its changes (`holdsFor`) opens at the bottom once they
 * come, as a session does that was not kept.
 */
function keptView(id) {
    const kept = keptViews.get(id);

    keptViews.delete(id);
    synced = null;
    shownSeen = kept?.seen ?? null;

    if (kept === undefined) {
        // Not in memory: the device may have it (`showKept` reads it). Until that read, or the server's view, the
        // transcript shows the loading screen in the session's pane.
        return {
            view: emptyView(),
            transcriptFrom: null,
            transcriptPlace: null,
            holding: null,
        };
    }

    const hold = holdsFor(kept);
    const place = hold ? null : kept.place;

    return {
        view: kept.view,
        transcriptFrom: place?.from ?? null,
        transcriptPlace: place === null ? null : { keep: place.keep },
        holding: hold ? id : null,
    };
}

/**
 * What this tab has of the session it shows, for the server (`have` in `/api/events`): the order's ids up to the last
 * one it has, as a fingerprint, and from where on it has their entries. The server checks it (`Room.push`), and then
 * leaves those out of the view it sends. Null with nothing to name.
 */
function haveOf(view) {
    // A light entry (`partial`) is not had: the server sends it whole after it, and would not if it were named.
    if (
        view.conversation?.id !== store.state.conversationId ||
        view.build == null ||
        [...view.entries.values()].some((entry) => entry.partial)
    ) {
        return null;
    }

    const from = loadedFrom(view);
    const count = view.order.length;

    return from >= count
        ? null
        : `${from}.${count}.${fingerprint(view.order.join(","))}.${view.build}`;
}

/**
 * Whether a view that goes on from `orderFrom` goes on from what this tab has: the same session, with that much order.
 * A full one goes on from what this tab kept (`have`); an update from the order the tab has, all of it.
 */
function goesOn(view, data) {
    return (
        view.conversation?.id === data.conversation.id &&
        (data.full ? view.order.length >= data.orderFrom : view.order.length === data.orderFrom)
    );
}

function applyView(data) {
    // One of a session this tab has left, sent before the server heard of the switch (`show`): not the one it shows.
    if (data.conversation.id !== store.state.conversationId) {
        return;
    }

    // A view that goes on from what this tab kept must go on from what it has. If it does not, which should not happen,
    // the session opens again from the start.
    if (data.orderFrom !== undefined && !goesOn(store.state.view, data)) {
        keptViews.delete(data.conversation.id);
        dropFromDevice(data.conversation.id);
        store.set({ view: emptyView() });
        connect();

        return;
    }

    if (data.full) {
        synced = data.conversation.id;
    }

    // A session held for its changes (`holdsFor`) shows with them.
    store.set((state) => ({
        view: mergeView(state.view, data),
        missing: null,
        holding: null,
    }));
}

/**
 * PiP's conversation, for its panel (`pip.js`): the same view, from a view of its own beside the session's. It names
 * nothing kept, so only an update goes on from its order; one that does not fit opens the panel's view again.
 */
function applyPipView(data) {
    // A new connection opens the panel's view again (`pip.js`), with all of its order.
    if (data.orderFrom !== undefined && !goesOn(store.state.pipView, data)) {
        store.set({ pipView: emptyView() });
        connect();

        return;
    }

    store.set((state) => ({ pipView: mergeView(state.pipView, data) }));
}

/**
 * A view after an update from the server: the full view, or what changed since the last one. A full view of the same
 * conversation, as after a reconnect, keeps the entries loaded before (`loadEarlier`): it brings only the newest.
 */
function mergeView(current, data) {
    const same = current.conversation?.id === data.conversation.id;
    const base = data.full || !same ? emptyView() : current;
    const build = store.state.server?.build;

    // Nothing came after what this tab kept (`have`): the same order and Map, as for an update that brings none.
    const nothingNew =
        data.full &&
        same &&
        data.orderFrom === current.order.length &&
        data.order.length === 0 &&
        data.entries.length === 0;
    // Most updates while Pi writes bring no entries: the same Map then, so what is built from it (the transcript's rows)
    // is not built again for each of them.
    const unchanged =
        nothingNew || (!data.full && same && data.entries.length === 0 && !data.order);
    const entries = unchanged
        ? current.entries
        : new Map(data.full && same ? current.entries : base.entries);

    // A light one held from before (the tab left before the whole one came) goes: past the newest rows, the server
    // counts it as sent, so only `loadEarlier` brings it whole, and it asks for what is missing.
    if (data.full && same && !unchanged) {
        for (const [id, entry] of entries) {
            if (entry.partial) {
                entries.delete(id);
            }
        }
    }

    for (const entry of data.entries) {
        // A light one (`partial`) does not replace the whole one this tab has, as after a reconnect: it is sent whole
        // again right after.
        const had = entries.get(entry.id);

        if (entry.partial && had !== undefined && !had.partial) {
            continue;
        }

        entries.set(entry.id, entry);
    }

    // Only the end of the order comes after what this tab kept (`have`): it goes on from `orderFrom`.
    const order = nothingNew
        ? current.order
        : data.order === undefined
          ? base.order
          : data.orderFrom === undefined
            ? data.order
            : current.order.slice(0, data.orderFrom).concat(data.order);

    if (data.order && !nothingNew) {
        const keep = new Set(order);

        for (const id of entries.keys()) {
            if (!keep.has(id)) {
                entries.delete(id);
            }
        }
    }

    return {
        ...base,
        conversation: data.conversation,
        entries,
        order,
        // The build of the server that made these entries (an entry is as its code projects it), for what this tab tells
        // the next one it has (`have`). A full view from another build, after a restart with new code, over entries the
        // tab kept, mixes the two: null, and such a view is neither kept nor named.
        build: !data.full
            ? base.build
            : !same || current.build === build || data.orderFrom !== undefined
              ? build
              : null,
        live: mergeLive(base.live, data.live),
        agent: data.agent,
        stats: data.stats,
        clients: data.clients,
        viewers: data.viewers,
        approvals: data.approvals,
        // The server sends these again only when they change: a missing one keeps its last value.
        inbox: data.inbox ?? base.inbox,
        artifacts: data.artifacts ?? base.artifacts,
        artifactsEnded: data.artifactsEnded ?? base.artifactsEnded,
        surfaces: mergeSurfaces(base.surfaces, data),
        subagents: data.subagents ?? base.subagents,
        authors: data.authors ?? base.authors,
        linkedPeers: data.linkedPeers ?? base.linkedPeers,
        reactions: data.reactions ?? base.reactions,
        pins: data.pins ?? base.pins,
        turns: data.turns ?? base.turns,
        decisions: data.decisions ?? base.decisions,
        plan: data.plan ?? base.plan,
        schedules: data.schedules ?? base.schedules,
        // What a Stop held out of the queue: it waits until someone sends it.
        held: data.held ?? base.held,
        // No goal is null, which the server sends too: only a missing field keeps the last value.
        goal: data.goal === undefined ? base.goal : data.goal,
        // The session's PR watch, or null: the same.
        watch: data.watch === undefined ? base.watch : data.watch,
        // Why subagents' reports wait (a spend limit), or null when none do: the subagents bar says it.
        subagentsHeld: data.subagentsHeld === undefined ? base.subagentsHeld : data.subagentsHeld,
        // What the folder has checked out: `{ branch }` or `{ detached }`, and null outside a repository.
        branch: data.branch === undefined ? base.branch : data.branch,
    };
}

/**
 * The surfaces after a view: a full one (`base` is empty then) holds them all; an update brings the ones whose revision
 * is new (`surfaces`) and names the ones that left (`surfacesGone`). The same map when nothing changed.
 */
function mergeSurfaces(had, data) {
    const gone = data.surfacesGone ?? [];

    if (data.surfaces === undefined && gone.length === 0) {
        return had;
    }

    const next = { ...had, ...data.surfaces };

    for (const id of gone) {
        delete next[id];
    }

    return next;
}

let reconnecting = false;

/**
 * The live run from an update, whose message may come as what changed (`liveMessage`). One that does not fit what this
 * tab has, which should not happen, keeps the message as it was and connects again for a full view.
 */
function mergeLive(current, live) {
    if (live.generation?.message?.keep === undefined) {
        return live;
    }

    const had = current.generation?.message;
    let message = liveMessage(had, live.generation.message);

    if (message === null) {
        message = had;

        // One batch of events may hold several such updates: connect once.
        if (!reconnecting) {
            reconnecting = true;
            setTimeout(() => {
                reconnecting = false;
                connect();
            });
        }
    }

    return { ...live, generation: { ...live.generation, message } };
}

/** The `moving` marks that a session list has not caught up with yet: it still shows those sessions where they were. */
export function stillMoving(moving, sessions) {
    const next = { ...moving };

    for (const session of sessions) {
        if (next[session.id] === Boolean(session.archived)) {
            delete next[session.id];
        }
    }

    return next;
}

/** Whether two values the server sent as JSON are the same: the same plain values, arrays, and objects, all the way down. */
function sameJson(a, b) {
    if (a === b) {
        return true;
    }

    if (
        typeof a !== "object" ||
        typeof b !== "object" ||
        a === null ||
        b === null ||
        Array.isArray(a) !== Array.isArray(b)
    ) {
        return false;
    }

    const keys = Object.keys(a);

    return (
        keys.length === Object.keys(b).length &&
        keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
    );
}

/**
 * What the server sent, or what the store has when it is the same. Each connect sends hello and the lists again, mostly
 * as they were: what did not change keeps its identity, so memos hold and identity checks (`theme.js`) see no change.
 */
const kept = (had, next) => (sameJson(had, next) ? had : next);

/** A list of items with ids, each item kept where it is the same, and the list itself when all are: one session changed draws one row again. */
function keptEach(had, next) {
    if (!Array.isArray(had) || !Array.isArray(next)) {
        return next;
    }

    const byId = new Map(had.map((item) => [item?.id, item]));
    const items = next.map((item) => kept(byId.get(item?.id), item));

    return items.length === had.length && items.every((item, index) => item === had[index])
        ? had
        : items;
}

/** How far the server's clock is ahead of this browser's, from its hellos (`seen.js`); undefined before the first. */
let clockOffset;

export const serverClockOffset = () => clockOffset ?? 0;

/**
 * When this tab asked for the hello its new connection brings first (`fitClock`): the server reads its clock after
 * that. Undefined for a hello the server sends of itself, or after a stream reconnects by itself.
 */
let helloAsked;

/**
 * The server's facts from a hello. Its clock (`now`) is new in each one and is no change to them: the clock goes to
 * `clockOffset`, and the facts keep the clock of the hello that brought them. `asked`: when this tab asked for it.
 */
function keptServer(had, next, asked) {
    if (typeof next?.now === "number") {
        clockOffset = fitClock(clockOffset, next.now, moment(), asked);
    }

    return had && next && sameJson({ ...had, now: 0 }, { ...next, now: 0 }) ? had : next;
}

/** Set only what changed, and nothing when nothing did: data sent again as it was draws nothing again. */
function setChanged(change) {
    const changed = Object.entries(change).filter(([key, value]) => store.state[key] !== value);

    if (changed.length > 0) {
        store.set(Object.fromEntries(changed));
    }
}

/** Who hears extensions' events: `extension-ui.js`, which imports this module and so cannot be imported here. */
const extensionListeners = new Set();

/** Who hears the notifications for an embedder: `embedder.js`, which imports this module. */
const embedderListeners = new Set();

/** Hear the notifications the server sends this page's embedder (`embedder-notify`). */
export function onEmbedderNotify(listener) {
    embedderListeners.add(listener);

    return () => embedderListeners.delete(listener);
}

/** Hear the events extension modules send their browser modules: `{ module, event, data }`. */
export function onExtensionEvent(listener) {
    extensionListeners.add(listener);

    return () => extensionListeners.delete(listener);
}

/** What the server sends, by event name. Both transports deliver the same events. */
const handlers = {
    // Sent again on each connect, mostly as it was: what is the same keeps its identity (`kept`).
    hello: (data, generation) => {
        if (!acceptPerson(data.user, generation)) {
            return;
        }

        const state = store.state;
        // Only a new connection's first hello answers this tab's asking; any later one, the server sent of itself.
        const asked = helloAsked;

        helloAsked = undefined;

        // A server that runs other code sends entries otherwise; and this person's rights may have changed (a role, the
        // sessions shared with them), or another person signed in: what this tab kept goes, and the view it shows is not
        // kept when it leaves. A restart with the same code keeps it all.
        if (
            (state.server != null && data.server?.build !== state.server.build) ||
            (state.me && !sameJson(state.me, data.user))
        ) {
            forgetKept();
        }

        tidyDevice(data.user, data.server);

        setChanged({
            me: kept(state.me, data.user),
            users: keptEach(state.users, data.users),
            folderFavorites: kept(state.folderFavorites, data.folderFavorites ?? []),
            models: kept(state.models, data.models),
            guard: kept(state.guard, data.guard),
            server: keptServer(state.server, data.server, asked),
            // Every theme folder (`theme.js`): an older server lists none.
            themeList: kept(state.themeList, Array.isArray(data.themes) ? data.themes : []),
            // This connection's id, which peek lists name (`peeks.js`). `GET /api/me` answers without one.
            ...(data.connection === undefined ? {} : { streamId: data.connection }),
        });
        // The sessions used last, from the device into memory, once the page settles: after a reload they open at once.
        setTimeout(() => void warmFromDevice(), 1500);
    },
    sessions: (list) => {
        const state = store.state;
        const sessions = keptEach(state.sessions, list);

        // A session gone from the list (no longer shared with this person): nothing kept stays, its subagents' views
        // included, and the view shown is not kept when the tab leaves it, though the list may come before the server
        // says it is missing (a reconnect). Rare: only a person's access takes a session out of their list.
        if (sessions !== state.sessions) {
            const listed = new Set(sessions.map((session) => session.id));

            if (state.sessions.some((each) => !listed.has(each.id))) {
                forgetKept();
            }
        }

        setChanged({
            sessions,
            sessionsLoaded: true,
            moving: kept(state.moving, stillMoving(state.moving, sessions)),
        });
    },
    "folder-favorites": (folderFavorites) =>
        setChanged({ folderFavorites: kept(store.state.folderFavorites, folderFavorites) }),
    // Looks at sessions, on this person's other tabs and devices (`seen.js`). Not a session event: it holds across switches.
    seen: (seen) => setChanged({ seenRemote: { ...store.state.seenRemote, ...seen } }),
    models: (models) => setChanged({ models: kept(store.state.models, models) }),
    // A theme folder came, went, or changed (`theme.js` loads its new version).
    themes: (themeList) => setChanged({ themeList: kept(store.state.themeList, themeList) }),
    // Every subagent in every session, while this tab shows the subagents board (`subagents-board.js`).
    subagents: (agents) => store.state.board === "subagents" && store.set({ boardAgents: agents }),
    view: applyView,
    // A switch on this connection went through (`switchTo`): what comes of a session after it is the new one's.
    switched: (data) => {
        if (data.seq === switchSeq) {
            switching = null;
        }
    },
    // This person's PiP: its conversation, whether it works, and when it last answered (`pip.js`); null for none.
    // Sent again on each connect, mostly as it was.
    pip: (pip) => setChanged({ ...pipLayout(pip), pip: kept(store.state.pip, pip) }),
    // PiP's conversation, while this tab's PiP panel is open.
    pipview: applyPipView,
    // The owner's usage left of each provider, as its last response said (the server sends it to nobody else).
    usage: (usage) => store.set({ usage }),
    chat: applyChat,
    presence: (data) =>
        data.conversationId === store.state.conversationId && store.set({ presence: data.people }),
    notes: (data) =>
        data.conversationId === store.state.conversationId &&
        store.set({ notes: { text: data.text, rev: data.rev, by: data.by, at: data.at } }),
    browser: (data) =>
        data.conversationId === store.state.conversationId && store.set({ browser: data }),
    // Another session as its peek tile shows it (`peeks.js`): kept after it scrolls away, as the tile's last look.
    peek: (data) =>
        store.set((state) => ({ peeks: { ...state.peeks, [data.conversationId]: data } })),
    users: (users) => setChanged({ users: keptEach(store.state.users, users) }),
    // Pi's lessons changed somewhere: a Memory sheet or menu that shows them fetches them again (`sheets/memory.js`).
    memory: () => store.set((state) => ({ memoryRev: (state.memoryRev ?? 0) + 1 })),
    // Not this person's to see (any more), or gone: nothing of it stays in this tab, kept or shown.
    missing: (data) => {
        keptViews.delete(data.conversationId);
        dropFromDevice(data.conversationId);
        store.set((state) => ({
            // Said of a session this tab has since left (`show`), it is not what the tab shows.
            ...(state.conversationId === data.conversationId
                ? { missing: data.message, holding: null }
                : {}),
            ...(state.view.conversation?.id === data.conversationId ? { view: emptyView() } : {}),
        }));
    },
    // An event an extension module sent its browser module (`extension-ui.js`).
    ext: (data) => {
        for (const listener of extensionListeners) {
            listener(data);
        }
    },
    // A notice may link to a conversation, such as a mention elsewhere: tapping it goes there.
    notice: (data) => {
        const id = notify(
            data.level,
            data.message,
            data.link
                ? () =>
                      navigate(data.link.conversationId, {
                          sheet: data.link.sheet ? { type: data.link.sheet } : null,
                      })
                : undefined,
        );

        // A mention's: reading that chat takes it down.
        if (data.link?.sheet === "chat") {
            chatNotices.set(id, data.link.conversationId);
        }
    },
    auth: (data) => handleAuth(data),
    // A notification for the embedder this page runs in, which shows it itself (`web/embedder.js`).
    "embedder-notify": (data) => embedderListeners.forEach((listener) => listener(data)),
    closing: () => store.set({ connection: "closed" }),
    reload: () => {
        // A web file changed on the server. Message, notes, and attachment drafts survive when browser storage works;
        // an open provider sign-in does not.
        setTimeout(() => location.reload(), 150);
    },
};

/**
 * What this code understands of the server's updates, sent with each connection. 2: it keeps the queue when an update
 * leaves it out. 3: it takes the message being written as what changed (`mergeLive`). 4: a full view brings only the
 * entries of the newest rows, and it loads earlier ones as it shows them (`loadEarlier`). 5: those entries come light
 * (`partial`) at first, whole in the update after. 6: it names what it kept of the session it opens (`have`), and takes a
 * view that leaves that out (`orderFrom`). The server sends a tab below 3 the whole message with each update, and one
 * whose code names none (as a tab asleep through an update keeps) the queue too.
 */
const PROTOCOL = 6;
const TRANSPORT_KEY = "pocket.transport";
const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(location.hostname);
/** After an event stream stalls on this address, poll for a day, then try the stream again: one slow start is not forever. */
const POLL_FOR_MS = 24 * 60 * 60_000;

const pollHere = () => {
    const saved = localStorage.getItem(TRANSPORT_KEY) ?? "";

    // Saved before the choice had a time: a choice made now.
    if (saved === "poll") {
        localStorage.setItem(TRANSPORT_KEY, `poll:${Date.now()}`);
    }

    const [mode, at] = (localStorage.getItem(TRANSPORT_KEY) ?? "").split(":");

    return mode === "poll" && Date.now() - Number(at) < POLL_FOR_MS;
};

/**
 * A new stream hears the server's first ping at once. One that hears nothing at all for this long (times the tries in a
 * row) is stuck before it began, as on a half-open connection: it is made again.
 */
const FIRST_DATA_MS = 10_000;

/** Event stream reconnects in a row that the browser gave up on, for the pause before the next one. */
let streamRetries = 0;
/** The server's ping period, from the last stream that heard a ping: a new stream is watched from its start. */
let pingPeriod = 0;
/** Streams in a row on this page that went quiet after a whole first batch and at most one ping (`streamEvents`). */
let quietStreams = 0;

const connected = () => store.state.connection !== "open" && store.set({ connection: "open" });

export function connect() {
    source?.close();
    // A new connection names the session itself: a switch still on its way is no longer awaited.
    switching = null;
    switchSeq++;
    store.set({ connection: "connecting" });
    source = pollHere() && !local ? pollEvents() : streamEvents(eventsQuery(true));
}

/** Reset reconnect backoff and open a fresh server connection right away. */
export function reconnectNow() {
    if (changingAccount) {
        return;
    }

    if (accountCover !== null) {
        void restoreAccount();

        return;
    }

    streamRetries = 0;
    quietStreams = 0;
    connect();
}

/**
 * What a new connection asks for: this tab, what its code understands, the session it shows now (a switch changes it
 * on the connection it has), and, with `kept`, what it kept of that session.
 */
function eventsQuery(kept) {
    const id = store.state.conversationId;
    const have = kept && id !== null ? haveOf(store.state.view) : null;
    // An embedder that shows notifications itself gets them over this connection (`web/host.js`).
    const embedder = hostCan("notify") ? "&embedder=notify" : "";
    const session = id === null ? "" : `&c=${id}`;
    const resume = have === null ? "" : `&have=${have}`;

    return `tab=${encodeURIComponent(TAB)}&p=${PROTOCOL}${session}${resume}${embedder}`;
}

let accountCover = null;
let accountRequest = null;
let accountRetry;
let accountFailures = 0;

/** Cover a frozen page until the server confirms whose cookie the browser has now. */
function coverAccount() {
    if (accountCover !== null) {
        return;
    }

    accountCover = document.createElement("dialog");
    accountCover.className = "account-cover";
    accountCover.setAttribute("aria-labelledby", "account-check-status");
    accountCover.innerHTML = `<div class="plain">
        <p id="account-check-status" role="status">Checking who is signed in…</p>
        <button type="button">Retry</button>
    </div>`;
    accountCover.addEventListener("cancel", (event) => event.preventDefault());
    accountCover.querySelector("button").addEventListener("click", () => void restoreAccount());
    document.body.append(accountCover);
    accountCover.showModal();
}

async function restoreAccount() {
    // Kept as it left to change accounts (a sign-out goes to "/"), and back: its requests stay refused,
    // and a refusal is no sign-out of the person, so it loads again.
    if (changingAccount) {
        location.reload();

        return;
    }

    clearTimeout(accountRetry);
    accountRequest?.abort();
    coverAccount();
    const request = new AbortController();
    const generation = accountGeneration;
    const timeout = setTimeout(() => request.abort(), 10_000);

    accountRequest = request;

    try {
        const hello = await api("me", undefined, { signal: request.signal });

        if (accountRequest !== request) {
            return;
        }

        if (!hello.user || !acceptPerson(hello.user, generation)) {
            reloadAccount();

            return;
        }

        accountFailures = 0;
        accountCover.close();
        accountCover.remove();
        accountCover = null;
        connect();
    } catch (error) {
        if (accountRequest !== request) {
            return;
        }

        if (generation !== accountGeneration) {
            reloadAccount();

            return;
        }

        if (error.status === 401) {
            personStorage.clear();
            reloadAccount();
        } else {
            accountFailures++;
            accountCover.querySelector("p").textContent =
                accountFailures >= 3
                    ? "The server cannot be reached. Try again."
                    : "Checking who is signed in…";
            accountRetry = setTimeout(
                restoreAccount,
                Math.min(30_000, 1000 * 2 ** Math.min(accountFailures - 1, 5)),
            );
        }
    } finally {
        clearTimeout(timeout);

        if (accountRequest === request) {
            accountRequest = null;
        }
    }
}

// A frozen page must not hold an event stream or show its old account on return. Checking the cookie keeps a
// same-person restore intact, including uploads still held only in memory.
addEventListener("pagehide", (event) => {
    source?.close();
    source = null;
    clearTimeout(accountRetry);
    accountRequest?.abort();
    accountRequest = null;

    if (event.persisted) {
        coverAccount();
    }
});
addEventListener("pageshow", (event) => {
    if (event.persisted) {
        void restoreAccount();
    }
});

/** Server-sent events: one long response the server writes to as things change. */
function streamEvents(query) {
    const generation = accountGeneration;

    helloAsked = moment();
    const events = new EventSource(`/api/events?${query}`);
    /** The session its address names: a retry by the browser asks for that one again. */
    const named = store.state.conversationId;
    /** The first batch arrived whole: the session's view, or the session list when no session is open. */
    let settled = false;
    const settles = named !== null ? ["view", "missing"] : ["sessions"];
    let heardAt = Date.now();
    let pingMs = pingPeriod;
    let pings = 0;
    let heardAny = false;
    let watchdog;
    const connection = {
        close() {
            clearTimeout(fallback);
            clearTimeout(firstData);
            clearInterval(watchdog);
            events.close();
        },
        /** No error comes when a stream goes half-open or the phone suspended the page: only a missed ping shows it. */
        silent: (missed) => pingMs > 0 && Date.now() - heardAt > pingMs * missed,
    };
    // Some tunnels hold the stream back. A Cloudflare quick tunnel passes it on in 64 KiB blocks and keeps the rest, so
    // a long session's first view can stop partway after its small first events got through. The stream counts as
    // working only once that first batch is whole; otherwise poll instead, and remember that for this address.
    const fallback = local
        ? undefined
        : setTimeout(() => {
              if (settled || source !== connection) {
                  return;
              }

              localStorage.setItem(TRANSPORT_KEY, `poll:${Date.now()}`);
              connect();
          }, 6000);
    // Away from this computer the fallback above polls first; here, or with a fallback that has nothing to do, a
    // stream that never hears its first ping must not leave the tab at "connecting".
    const firstData = setTimeout(
        () => {
            if (heardAny || source !== connection) {
                return;
            }

            streamRetries++;
            connect();
        },
        Math.min(60_000, FIRST_DATA_MS * (streamRetries + 1)),
    );

    // A stream that dies before its first ping (a phone locked within one period) is watched too.
    const watch = () => {
        watchdog = setInterval(() => {
            if (source === connection && connection.silent(2.5)) {
                // A whole first batch, then no ping after the first: the path holds small events back (a tunnel, an
                // older server), so a new stream would go quiet too. Poll instead, as the first-batch fallback does,
                // but only the second time in a row: one can be a healthy path cut off (a network change, a lock).
                if (!local && settled && pings <= 1 && ++quietStreams >= 2) {
                    localStorage.setItem(TRANSPORT_KEY, `poll:${Date.now()}`);
                }

                connect();
            }
        }, pingMs);
    };

    if (pingMs > 0) {
        watch();
    }

    events.addEventListener("ping", (event) => {
        const every = Number(JSON.parse(event.data).every);

        if (every > 0 && every !== pingMs) {
            pingMs = pingPeriod = every;
            clearInterval(watchdog);
            watch();
        }

        pings++;
        heardAny = true;

        if (pings > 1) {
            quietStreams = 0;
        }

        heardAt = Date.now();
    });

    for (const [name, handler] of Object.entries(handlers)) {
        events.addEventListener(name, (event) => {
            heardAt = Date.now();
            heardAny = true;

            if (source !== connection) {
                return;
            }

            if (settles.includes(name)) {
                settled = true;
            }

            heard(name, JSON.parse(event.data), handler, generation);
        });
    }

    events.onopen = () => {
        if (source !== connection) {
            return;
        }

        streamRetries = 0;
        connected();
    };

    events.onerror = async () => {
        if (source !== connection) {
            return;
        }

        store.set({ connection: "closed" });

        // Switched on this connection since it opened (`show`): the browser's retry would ask for the session its address
        // names. A new connection names the one shown; it hears a 401 as this one does.
        if (named !== store.state.conversationId) {
            connect();

            return;
        }

        // EventSource retries by itself after a network error; a 401 needs a sign-in instead.
        try {
            await api("me");
        } catch (error) {
            if (error.status === 401) {
                connection.close();
                store.set({ me: null });

                return;
            }
        }

        // It gives up for good when a retry gets an answer other than 200, such as a tunnel's 502 while the server
        // restarts. Start a new stream after a pause that grows with each try.
        if (events.readyState === EventSource.CLOSED && source === connection) {
            // A stream that failed was not held back: no reason to switch this address to polling.
            clearTimeout(fallback);
            streamRetries++;
            setTimeout(
                () => source === connection && connect(),
                Math.min(10_000, 1000 * streamRetries),
            );
        }
    };

    return connection;
}

// ─── Switching sessions on the connection the tab has ─────────────────────────────────────────────────────────────

/** Events about the session a tab shows: while a switch is on its way, those that come are the old session's. */
const SESSION_EVENTS = new Set(["view", "chat", "notes", "presence", "browser", "missing"]);
/** The number of the last switch asked, so the server drops one that arrives after a newer one. */
let switchSeq = 0;
/** The switch on its way: its number, until the server's `switched` says it went through. */
let switching = null;

/** Pass an event on to its handler, unless it is about the session the tab is leaving. */
function heard(name, data, handler, generation) {
    if (changingAccount || (switching !== null && SESSION_EVENTS.has(name))) {
        return;
    }

    handler(data, generation);
}

/**
 * Show the session the tab now shows (`conversationId`, null for the list) on the connection it has, rather than a new
 * one: no hello, list, or PiP state comes again, and nobody sees this person leave and come back. A server that cannot
 * (an older one, or no connection open) gets a new connection, as before.
 */
function show() {
    const connection = store.state.streamId;

    if (
        store.state.server?.switches !== true ||
        !connection ||
        !source ||
        store.state.connection !== "open"
    ) {
        connect();

        return;
    }

    const id = store.state.conversationId;
    const seq = ++switchSeq;

    switching = seq;
    api("switch", {
        connection,
        c: id,
        have: id === null ? null : haveOf(store.state.view),
        seq,
    }).catch(() => {
        // The connection closed, or the server started again: a new one, which names the session.
        if (switchSeq === seq) {
            connect();
        }
    });
}

/** A first poll waits for its session's first view to be built, which can take long on a large session. */
const FIRST_POLL_MS = 60_000;
/** A poll that hears nothing past its hold, and a margin for a slow link, hangs on a half-open connection. */
const pollStallMs = (hold) => hold * 1.5 + 2000;

async function readJson(response, progress) {
    const reader = response.body.getReader();
    const parts = [];

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        parts.push(value);
        progress();
    }

    return JSON.parse(await new Blob(parts).text());
}

/** Long polling: each request waits for events and returns them; the next one acknowledges what arrived. */
function pollEvents() {
    let session = null;
    let ack = 0;
    /** How long the server holds a poll with nothing to say: it says so in each answer. */
    let hold = 25_000;
    let stopped = false;
    let request = null;
    const connection = {
        close() {
            stopped = true;
            request?.abort();

            if (session) {
                fetch(`/api/poll?session=${session}&close=1`, { keepalive: true }).catch(() => {});
            }
        },
    };

    (async () => {
        let failures = 0;

        while (!stopped) {
            request = new AbortController();
            const asked = moment();
            const named = store.state.conversationId;
            let fresh = false;
            const generation = accountGeneration;
            // A request that hears nothing for too long is given up and asked again: the next one, on a new
            // connection, gets what this one would have brought, as it acknowledges no more.
            let stall;

            const quiet = (ms) => {
                clearTimeout(stall);
                const asking = request;

                stall = setTimeout(() => asking.abort(), ms);
            };

            // Until its headers come, the server may build a whole first view (a session it no longer knows), which a
            // retry would start again: each try in a row waits twice as long.
            quiet(
                (session === null ? FIRST_POLL_MS : pollStallMs(hold)) * 2 ** Math.min(failures, 4),
            );

            try {
                // A poll the server no longer knows (it started again, or this tab fell far behind) attaches afresh: it
                // names the session shown now, which a switch may have changed (`show`).
                const response = await fetch(
                    `/api/poll?${eventsQuery(session === null)}${session ? `&session=${session}&ack=${ack}` : ""}`,
                    { signal: request.signal, cache: "no-store" },
                );

                if (response.status === 401) {
                    clearTimeout(stall);
                    stopped = true;
                    store.set({ me: null });

                    return;
                }

                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}`);
                }

                quiet(pollStallMs(hold));
                const data = await readJson(response, () => quiet(pollStallMs(hold)));

                clearTimeout(stall);

                if (stopped || source !== connection) {
                    return;
                }

                if (data.hold > 0) {
                    hold = data.hold;
                }

                if (data.session !== session) {
                    // A new session (first poll, or the server restarted): it starts with hello and a full view. The
                    // server made that session, and read the hello's clock, after this request went out.
                    session = data.session;
                    ack = 0;
                    helloAsked = asked;
                    // It named the session shown when it was asked: a switch still on its way went to the old one.
                    switching = null;
                    switchSeq++;
                    fresh = true;
                }

                failures = 0;
                connected();

                for (const item of data.events) {
                    if (item.seq <= ack) {
                        continue;
                    }

                    ack = item.seq;

                    if (handlers[item.event]) {
                        heard(item.event, item.data, handlers[item.event], generation);
                    }
                }

                // The tab switched while it was asked: the new session shows the old one, so switch it too.
                if (fresh && named !== store.state.conversationId) {
                    show();
                }
            } catch {
                clearTimeout(stall);

                if (stopped) {
                    return;
                }

                failures++;

                if (store.state.connection === "open") {
                    store.set({ connection: "closed" });
                }

                await new Promise((resolve) =>
                    setTimeout(resolve, Math.min(10_000, 1000 * failures)),
                );
            }
        }
    })();

    return connection;
}

/** Sign-ins that ended, or whose dialog was closed here: what the server still says about them shows nothing. */
const endedSignIns = new Set();

/** The dialog of a sign-in (`AuthDialog`), as the server's words about it come. */
function handleAuth(data) {
    if (endedSignIns.has(data.flowId)) {
        return;
    }

    if (data.step === "done") {
        endedSignIns.add(data.flowId);
    }

    store.set((state) => {
        const flow =
            state.auth?.flowId === data.flowId
                ? state.auth
                : {
                      flowId: data.flowId,
                      providerId: data.providerId,
                      // Its id when the server sends no name (one not restarted since an update).
                      providerName: data.providerName ?? data.providerId,
                      events: [],
                      prompt: null,
                      done: null,
                  };

        if (data.step === "prompt") {
            return { auth: { ...flow, prompt: { id: data.promptId, ...data.prompt } } };
        }

        if (data.step === "prompt-closed") {
            return { auth: flow.prompt?.id === data.promptId ? { ...flow, prompt: null } : flow };
        }

        if (data.step === "event") {
            return { auth: { ...flow, events: [...flow.events, data.event] } };
        }

        if (data.step === "done") {
            if (data.ok) {
                notify("info", `Signed in to ${data.providerName ?? data.providerId}.`);
            }

            return { auth: data.ok ? null : { ...flow, prompt: null, done: data } };
        }

        return {};
    });
}

/**
 * A sign-in's question was answered, and the server took the answer. The server's next words may have come first (the
 * next question, or the end, which closes the dialog or shows why it failed): the dialog waits for the provider only
 * while it still shows that sign-in asking that question.
 */
export function signInAnswered(flowId, promptId) {
    store.set((state) =>
        state.auth?.flowId === flowId && state.auth.prompt?.id === promptId
            ? { auth: { ...state.auth, prompt: null } }
            : {},
    );
}

/** A sign-in's dialog was closed: it stays closed, whatever the server still says about that sign-in. */
export function closeSignIn(flowId) {
    endedSignIns.add(flowId);
    store.set((state) => (state.auth?.flowId === flowId ? { auth: null } : {}));
}

/**
 * Go to a conversation (null: the home screen). With `over` (`{ id }`, the route under it), it opens over that route
 * as a board does: the entry keeps it, and the list keeps that session marked open (`openId`) until another route.
 * With `back`, it goes back to the route that one was opened over, keeping what stays open over both (a sheet).
 */
export function navigate(
    conversationId,
    { replace = false, sheet = null, over = null, back = false, family = null } = {},
) {
    const path = family
        ? familyPath(family.scope)
        : conversationId === null
          ? "/"
          : "/s/" + conversationId;
    const fromIndex = !!store.state.family && conversationId !== null;

    // A new route says what it is over; the same route keeps what its entry already says.
    const route =
        location.pathname !== path ||
        store.state.conversationId !== conversationId ||
        store.state.family?.scope !== family?.scope ||
        (!!family && store.state.family?.key !== family.key);

    if (route && back) {
        popRoute(path);
    } else if (route) {
        pushRoute(path, {
            replace,
            state: {
                ...(over === null ? {} : { over }),
                ...(family ? { familyKey: family.key } : {}),
                ...(fromIndex ? { fromIndex: true } : {}),
            },
        });
    }

    // The subagents board and extensions' pages show in the conversation's place: going to one, even the one under it,
    // closes them.
    if (store.state.board || store.state.page) {
        store.set({ board: false, boardAgents: null, page: null });
    }

    if (route || family) {
        store.set({ family, fromIndex, drawer: false });
    }

    // Its row tapped again counts too.
    opened(conversationId);

    if (store.state.conversationId === conversationId && source) {
        if (route && store.state.over?.id !== over?.id) {
            store.set({ over });
        }

        if (sheet) {
            openSheet(sheet);
        }

        return;
    }

    keepView(store.state.view);
    store.set((state) => ({
        ...(route ? { over } : {}),
        conversationId,
        ...keptView(conversationId),
        ...peopleFor(conversationId),
        ...keptReply(state, conversationId, route ? over : state.over),
        ...layoutPatch(layoutFor(conversationId)),
        browser: null,
        history: null,
        missing: null,
        drawer: false,
        ...sheetChange(sheet, state),
    }));
    showKept(conversationId);
}

export function openFamily(scope, query = "", origin = document.activeElement, filter = "all") {
    scope = String(scope);

    const open = store.state.family?.scope === scope ? store.state.family : null;

    // The index is open: a plain tap on its own link keeps the search it has.
    if (
        open &&
        ((query === "" && filter === "all") || (query === open.query && filter === open.filter))
    ) {
        store.set({ board: false, page: null, drawer: false, sheet: null });

        return;
    }

    const family = newFamilyVisit(scope, query, origin);

    family.filter = filter;

    // A new search takes the open index's place, still over the route it was opened over, so back leaves it once.
    if (open) {
        Object.assign(family, {
            origin: open.origin,
            opener: open.opener,
            sideQuery: open.sideQuery,
            sideTab: open.sideTab,
            drawer: open.drawer,
            sideScroll: open.sideScroll,
        });
    }

    navigate(null, { family, replace: !!open });
}

/**
 * Go up to the session this one belongs to (a subagent's parent). Opened over it, back to its entry, as a swipe back
 * goes; reached another way (the list, a notification), in this route's place. Either way no entry of this route stays
 * above the parent's, for back to open again.
 */
export function navigateUp(conversationId) {
    navigate(
        conversationId,
        routeUnder() === `/s/${conversationId}` ? { back: true } : { replace: true },
    );
}

/** The number of the last session gone to, so a read of the device that comes late does not show an older one. */
let going = 0;

/**
 * Show the session gone to on the connection (`show`): kept in memory, it shows already; otherwise the device may have
 * it, which a moment's read brings, and the server then sends only what came since.
 */
function showKept(id) {
    const turn = ++going;

    if (id === null || store.state.view.conversation != null || !onDevice()) {
        show();

        return;
    }

    void deviceView(id).then((found) => {
        if (turn !== going) {
            return;
        }

        if (found !== undefined) {
            store.set(found);
        }

        show();
    });
}

// Back or forward to another route. Back that only closes a layer (a sheet, a panel) is back.js's.
onRoute(() => {
    const id = routeConversation();
    const previous = store.state.family;
    const scope = /^\/s\/index\/([^/]+)$/.exec(location.pathname)?.[1];
    const family = scope && previous?.scope === scope ? previous : routeFamily();
    const returning = previous && previous !== family && previous.origin === location.pathname;

    if (family !== previous || store.state.fromIndex !== (routeState("fromIndex") === true)) {
        store.set({
            family,
            fromIndex: routeState("fromIndex") === true,
            board: false,
            page: null,
        });
    }

    if (returning) {
        restoreFamilyOpener(previous);
    }

    // The entry says what its route is over: in the same change as the route, so the open mark never jumps between.
    const over = store.state.over?.id === routeOver()?.id ? {} : { over: routeOver() };

    if (id === store.state.conversationId) {
        if ("over" in over) {
            store.set(over);
        }
    } else {
        opened(id);
        keepView(store.state.view);
        store.set({
            ...over,
            conversationId: id,
            ...keptView(id),
            ...peopleFor(id),
            ...keptReply(store.state, id, routeOver()),
            ...layoutPatch(layoutFor(id)),
            browser: null,
            history: null,
            missing: null,
            sheet: null,
            drawer: false,
        });
        showKept(id);
    }

    if (returning && previous.drawer) {
        store.set({ drawer: true, drawerReturn: previous });
    }
});

// A failed `/api/me` leaves this device snapshot on screen; its original provenance follows the next attempt.
let shownEarly = null;

export async function start() {
    const generation = accountGeneration;
    const retained = shownEarly;

    try {
        const asked = moment();
        // Read the device while asking who this is. The signed-in page supplies the same identity and build for
        // `usable`, never a browser-stored guess. Apply a checked copy as soon as the read finishes.
        const id = store.state.conversationId;
        const onDisk = id === null ? undefined : readDevice(id);
        const answer = api("me");

        // The request may fail before IndexedDB answers; it is handled by the await below.
        void answer.catch(() => {});
        const cached = await onDisk;
        const known = knownFromPage();
        const early =
            known === null ? undefined : adopt(id, cached, { me: known.user, server: known });

        if (early !== undefined) {
            shownEarly = { id, cached };
        }

        store.set(early ?? {});
        // Let App's queued render replace the static boot screen before revealing a checked transcript.
        queueMicrotask(() => document.getElementById("app")?.removeAttribute("hidden"));
        const hello = await answer;

        if (!acceptPerson(hello.user, generation)) {
            return;
        }

        store.set({
            me: hello.user,
            users: hello.users,
            models: hello.models,
            guard: hello.guard,
            server: keptServer(store.state.server, hello.server, asked),
            themeList: Array.isArray(hello.themes) ? hello.themes : [],
        });
        store.set(layoutPatch(firstLayout()));

        if (generation !== accountGeneration || changingAccount) {
            reloadAccount();

            return;
        }

        // Recheck the original record, including its owner, against `/api/me`. A changed sign-in, rights, build, or
        // device-cache policy must remove the early view, and must not keep it for a later switch, including on retry.
        const shown = early !== undefined ? { id, cached } : retained;

        if (
            shown !== null &&
            store.state.view.conversation?.id === shown.id &&
            !usable(shown.cached, shown.id)
        ) {
            forgetKept();
            store.set({
                view: emptyView(),
                transcriptFrom: null,
                transcriptPlace: null,
                holding: null,
            });
        } else if (store.state.view.conversation == null) {
            const found = adopt(id, cached);

            if (found !== undefined) {
                store.set(found);
            }
        }

        shownEarly = null;
        connect();
    } catch (error) {
        if (generation !== accountGeneration || changingAccount) {
            reloadAccount();

            return;
        }

        if (error.status === 401) {
            personStorage.clear();
        }

        store.set({ me: error.status === 401 ? null : undefined });
        queueMicrotask(() => document.getElementById("app")?.removeAttribute("hidden"));

        if (error.status !== 401) {
            notify("error", `Server unreachable: ${error.message}`);
            setTimeout(start, 3000);
        }
    }
}

// ─── Commands ───────────────────────────────────────────────────────────

const current = () => store.state.conversationId;

/**
 * A send's answer, which names what the send made (`key`). One that does not was not the server's, or was cut short:
 * an error with no status, as for no answer, since what came of the send is not known.
 */
const answered = (key) => (answer) => {
    if (answer?.[key] === undefined) {
        throw new ApiError(undefined, "The answer could not be read. Send it again: it goes once.");
    }

    return answer;
};

export const actions = {
    /** `inlineFiles`: the files the message mentions with @ go along with it. */
    submit: (text, attachments, mode, inlineFiles = false, requestId = uid()) =>
        api(`c/${current()}/submit`, {
            text,
            attachments,
            mode,
            requestId,
            ...(inlineFiles ? { inlineFiles } : {}),
        }).then(answered("submissionId")),
    /** Run a command in the session's folder (`!`); `context: false` keeps it from Pi (`!!`). */
    shell: (command, context, requestId = uid()) =>
        api(`c/${current()}/shell`, { command, context, requestId }).then(answered("taskId")),
    stopShell: (taskId) => api(`c/${current()}/shell/${taskId}/stop`, {}),
    /** Run an extension's command; sending the same request id again finds the first run. */
    extensionCommand: (commandId, args, requestId = uid()) =>
        api(`c/${current()}/extension-commands`, { commandId, args, requestId }).then(
            answered("taskId"),
        ),
    /** A file or folder for the viewer. */
    view: (path) => api(`c/${current()}/view?path=${encodeURIComponent(path)}`),
    /** What changed in the session's folder: git's uncommitted changes, and Pi's edits. */
    changes: (id = current()) => api(`c/${id}/changes`),
    branches: () => api(`c/${current()}/branches`),
    switchBranch: (target) => api(`c/${current()}/branch`, target),
    /** Undo the uncommitted changes to one file. */
    revert: (path) => api(`c/${current()}/changes/revert`, { path }),
    abort: () => api(`c/${current()}/abort`, {}),
    /** Send the request of a run that waits for its provider's limit now, not at its time. */
    retryLimit: (id = current()) => api(`c/${id}/limit/retry`, {}),
    chat: (text, quote) =>
        api(`c/${current()}/chat`, {
            text,
            requestId: uid(),
            ...(quote ? { quote: { entryId: quote.entryId } } : {}),
        }),
    react: (entryId, emoji) => api(`c/${current()}/react`, { entryId, emoji }),
    pin: (target) => api(`c/${current()}/pin`, target),
    saveNotes: (text, rev) => api(`c/${current()}/notes`, { text, rev }),
    turns: (action, to) => api(`c/${current()}/turns`, { action, ...(to ? { to } : {}) }),
    setAccess: (userId, patch) => api(`users/${encodeURIComponent(userId)}`, patch),
    withdraw: (submissionId) => api(`c/${current()}/withdraw`, { submissionId }),
    /** Move one's own queued message to "steer" or "followUp", or send it now with "interrupt". */
    move: async (submissionId, mode) => {
        const id = current();
        const before = store.state.view.inbox.find((item) => item.id === submissionId);
        const result = await api(`c/${id}/move`, { submissionId, mode });

        if (result?.ok !== true) {
            throw new ApiError(undefined, "The server did not confirm the move. Check the queue.");
        }

        // A mode change is saved before the reply. Show it without waiting for the view, but do not replace a card
        // the view has since updated or removed. An Interrupt is a task that has yet to send, not a mode change.
        const { view } = store.state;

        if (
            mode !== "interrupt" &&
            before !== undefined &&
            before.mode !== mode &&
            !changingAccount &&
            current() === id &&
            view.conversation?.id === id &&
            view.inbox.includes(before)
        ) {
            const inbox = view.inbox.map((item) => (item === before ? { ...item, mode } : item));

            store.set({ view: { ...view, inbox } });
        }

        return result;
    },
    editQueued: (submissionId, id = current()) => api(`c/${id}/edit-queued`, { submissionId }),
    /** What a Stop held: send them all, or drop one or take it back into the box, by its key. */
    sendHeld: () => api(`c/${current()}/held`, { action: "send" }),
    dropHeld: (key) => api(`c/${current()}/held`, { action: "drop", key }),
    editHeld: (key, id = current()) => api(`c/${id}/held`, { action: "edit", key }),
    configure: (change) => api(`c/${current()}/configure`, change),
    /** The owner's model and thinking level for new sessions, `{ provider, modelId, thinkingLevel }`; null clears it. */
    setDefaultModel: (choice) => api("settings", { defaultModel: choice }),
    compact: (instructions) => api(`c/${current()}/compact`, { instructions }),
    reset: (note) => api(`c/${current()}/reset`, { note }),
    setInstructions: (text) => api(`c/${current()}/instructions`, { text }),
    /** A new session with this one's history through `entryId`. */
    fork: (entryId, { worktree = false } = {}) =>
        api(`c/${current()}/fork`, { entryId, ...(worktree ? { worktree } : {}) }),
    forkSession: (id) => api(`c/${id}/fork`, {}),
    /** Send a message to Pi again in a fork that ends just before it: `{ text }` edits it, `{ model }` picks another model. */
    resend: (entryId, change = {}) => api(`c/${current()}/resend`, { entryId, ...change }),
    setPlan: (on) => api(`c/${current()}/plan`, { on }),
    approvePlan: () => api(`c/${current()}/plan`, { approve: true }),
    prompts: () => api(`c/${current()}/prompts`),
    trust: () => api(`c/${current()}/trust`),
    /** `trust`, `trust-parent`, or `distrust`, as Pi's `/trust` offers them. */
    setTrust: (choice) => api(`c/${current()}/trust`, { choice }),
    /** Pi's sessions from the terminal on this machine; one of them to look at; and one continued as a new session. */
    piSessions: (query = "") =>
        api(query === "" ? "pi-sessions" : `pi-sessions?q=${encodeURIComponent(query)}`),
    piSession: (path) => api(`pi-sessions/preview?path=${encodeURIComponent(path)}`),
    continuePiSession: (path) => api("pi-sessions/continue", { path }),
    /** `when` says when, then what Pi gets: `in 2h check the deploy`. Clock times are this device's. */
    schedule: (when) =>
        api(`c/${current()}/schedules`, {
            when,
            zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
    /** From the Schedules sheet's editor: `{ text, next?, every? }`, when as data. Clock times are this device's. */
    addSchedule: (schedule) =>
        api(`c/${current()}/schedules`, {
            ...schedule,
            zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
    /** The editor's change: it keeps the schedule's time zone unless it gives `zone`, for a new time of day. */
    updateSchedule: (id, schedule) =>
        api(`c/${current()}/schedules/${encodeURIComponent(id)}`, schedule, { method: "PUT" }),
    cancelSchedule: (id) => api(`c/${current()}/schedules/${encodeURIComponent(id)}/cancel`, {}),
    pauseSchedule: (id, paused) =>
        api(`c/${current()}/schedules/${encodeURIComponent(id)}/pause`, { paused }),
    setGoal: (command) => api(`c/${current()}/goal`, { command }),
    removeWorktree: (force) => api(`c/${current()}/worktree`, { remove: true, force }),
    clearGoal: () => api(`c/${current()}/goal`, { clear: true }),
    /** Watch the session's pull request: its branch's, or `pr` (a number or address). */
    watchPr: (pr) => api(`c/${current()}/watch`, pr ? { pr } : {}),
    unwatchPr: () => api(`c/${current()}/watch`, { stop: true }),
    /** Allow or deny a call; an ask (`host.ask`) is allowed with what was typed in its fields. */
    approve: (id, allow, values) =>
        api(`approvals/${encodeURIComponent(id)}`, {
            source: "app",
            allow,
            ...(values ? { values } : {}),
        }),
    /** `worktree`: the session works in a git worktree of its own, made from the folder. */
    createSession: (cwd, { worktree = false } = {}) =>
        api("sessions", { cwd, ...(worktree ? { worktree } : {}) }),
    updateSession: (id, patch) => api(`sessions/${id}`, patch),
    upload: (file) => api(`c/${current()}/upload?name=${encodeURIComponent(file.name)}`, file),
    fullEntry: (entryId) => api(`c/${current()}/entry/${entryId}`),
    /** Show a path in the server machine's file manager: the owner's only. */
    reveal: (path) => api(`c/${current()}/reveal`, { path }),
    history: (before) => api(`c/${current()}/history?before=${before}`),
    context: (before, query) => api(`c/${current()}/context?before=${before}&${query}`),
};

/**
 * Where the entries this tab has begin in the session's order: a view brings only the newest (protocol 4), and earlier
 * ones come as they are shown (`loadEarlier`). 0 when it has all of them.
 */
export function loadedFrom(view) {
    let at = view.order.length;

    while (at > 0 && view.entries.has(view.order[at - 1])) {
        at--;
    }

    return at;
}

/**
 * Whether the transcript can draw an entry: it is in the unbroken run of entries at the end of the order. An entry kept
 * from before a gap (a reconnect after many new rows, or a compaction) is held but not drawn.
 */
export function isLoaded(view, entryId) {
    const at = view.order.indexOf(entryId);

    return at !== -1 && at >= loadedFrom(view);
}

/** One request for earlier entries at a time, per conversation: its promise, which later callers share. */
let loading = null;

/**
 * Load entries of the active context before the ones this tab has: `rows` rows more (with their turn), back to the entry
 * `from`, or all of them with neither. Resolves once they are in the view; a view of another conversation by then, or a
 * new order without them (a compaction), takes nothing.
 */
export function loadEarlier({ rows, from } = {}) {
    const { view } = store.state;
    const conversationId = view.conversation?.id;
    const start = loadedFrom(view);

    if (conversationId === undefined || start === 0) {
        return Promise.resolve();
    }

    if (from !== undefined && isLoaded(view, from)) {
        return Promise.resolve();
    }

    if (loading?.conversationId === conversationId) {
        // One under way may not reach far enough: then this one asks again for the rest.
        return loading.promise.then(() => loadEarlier({ rows, from }));
    }

    const before = view.order[start];
    const query = from !== undefined ? `from=${from}` : rows !== undefined ? `rows=${rows}` : "";
    const promise = actions
        .context(before, query)
        .then((earlier) =>
            store.set((state) => {
                if (
                    state.view.conversation?.id !== conversationId ||
                    !state.view.order.includes(before)
                ) {
                    return {};
                }

                const keep = new Set(state.view.order);
                const entries = new Map();

                for (const entry of earlier) {
                    if (keep.has(entry.id)) {
                        entries.set(entry.id, entry);
                    }
                }

                // What the tab has wins, except a light one (`partial`): the one loaded is whole.
                for (const [id, entry] of state.view.entries) {
                    if (!entry.partial || !entries.has(id)) {
                        entries.set(id, entry);
                    }
                }

                return { view: { ...state.view, entries } };
            }),
        )
        .finally(() => {
            if (loading?.promise === promise) {
                loading = null;
            }
        });

    loading = { conversationId, promise };

    return promise;
}

/** The kinds of entries that show as transcript rows. */
const ROW_KINDS = new Set([
    "user",
    "assistant",
    "compaction",
    "reset",
    "shell",
    "command",
    "note",
    "turnNote",
    "fromPi",
]);

/** Entries that show as transcript rows. Tool results show inside their call's card instead. */
export const isRow = (entry) => ROW_KINDS.has(entry.kind);

/**
 * Show the transcript from this entry down when it is above the rows shown now, as for a jump to a pinned or quoted
 * message. Compares places in the transcript, not ids: after a compaction, the summary comes first with the newest id.
 */
export function revealEntry(entryId) {
    const { view, transcriptFrom } = store.state;

    if (transcriptFrom === null) {
        return;
    }

    const ids = view.order.filter((id) => {
        const entry = view.entries.get(id);

        return entry !== undefined && isRow(entry);
    });
    const at = ids.indexOf(entryId);
    const from = ids.indexOf(transcriptFrom);

    if (at !== -1 && (from === -1 || at < from)) {
        store.set({ transcriptFrom: entryId });
    }
}

// ─── The People panel ──────────────────────────────────────────────────────────────

/** Wide enough for the session list, the conversation, and a panel beside it: where the Browser panel docks too. */
const PEOPLE_DOCK = matchMedia("(min-width: 1100px)");

/**
 * Panels (People, Browser, Files) dock beside the conversation now; narrower, the Browser panel and the Files tile cover
 * the screen, and back closes them. A change re-renders (below).
 */
export const panelsBeside = () => PEOPLE_DOCK.matches;

/** The People panel shows beside the conversation now. */
export function peopleDocked(state = store.state) {
    return (
        state.peopleOpen &&
        PEOPLE_DOCK.matches &&
        Boolean(state.server?.chat) &&
        state.conversationId !== null &&
        !state.missing
    );
}

/**
 * What showing a sheet changes. On wide screens the chat docks beside the conversation instead, as the People panel, and
 * takes the Browser panel's place: both beside the conversation leave it too narrow.
 */
function sheetChange(sheet, state) {
    // Running now was a sheet; it is a board in the conversation's place now, wherever an old caller asks for it.
    if (sheet?.type === "running") {
        return { sheet: null, board: "running", boardAgents: null, page: null };
    }

    if (sheet?.type !== "chat" || !PEOPLE_DOCK.matches) {
        return { sheet };
    }

    return {
        sheet: null,
        peopleOpen: true,
        browserOpen: false,
        filesOpen: false,
        extPanel: null,
        peopleAsk: {
            tab: sheet.tab ?? null,
            highlight: sheet.highlight ?? null,
            n: state.peopleAsk.n + 1,
        },
    };
}

/**
 * The Files tile shows now: asked for, in a conversation, for someone who can steer, and not in the Browser panel's
 * place (one panel at a time). `App` draws it by this, and `openFile` opens files in it by this.
 */
export function filesShown(state = store.state) {
    // `browserAvailable()` (browser.js), which imports this module.
    const browsing =
        state.browserOpen && state.server?.extensions?.includes("pocket-browser") === true;

    return (
        state.filesOpen &&
        state.conversationId !== null &&
        !state.missing &&
        state.me?.role !== "viewer" &&
        !browsing
    );
}

/** Hide the People panel. Showing it is `openSheet({ type: "chat" })`, which docks it on wide screens. */
export function closePeople() {
    // Its active border goes to the conversation, not nowhere.
    if (document.documentElement.dataset.focus === "people-panel") {
        document.documentElement.dataset.focus = "pane";
    }

    store.set({ peopleOpen: false });
}

let chatLogs = 0;

/** A chat log is on screen, as the People sheet's or panel's Chat tab: call when it shows, and what it returns when it goes. */
export function chatLogShown() {
    chatLogs++;

    return () => {
        chatLogs--;
    };
}

// A window widened with the chat open as a sheet docks it. One narrowed hides the panel until it is wide again.
PEOPLE_DOCK.addEventListener("change", () => {
    const { sheet } = store.state;

    if (PEOPLE_DOCK.matches && sheet?.type === "chat") {
        openSheet(sheet);
    } else {
        store.set({});
    }
});

export function openSheet(sheet) {
    store.set((state) => ({ ...sheetChange(sheet, state), drawer: false }));
}

/** A rail or top-bar trigger starts a new navigation trail. Tapping the open destination closes it. */
export function toggleNavigation(sheet) {
    const current = store.state.sheet;

    if (current?.type === sheet.type && current.section === sheet.section) {
        closeSheet();
    } else {
        openSheet({ ...sheet, navigationRoot: true });
    }
}

/**
 * Put text into the message box in the session's place (after what is there: on a new paragraph, or with `inline`,
 * after a space), and files to attach, and close any sheet so it shows. The box of the conversation in that place
 * then takes it (`takeInsert`), also when it waits for a send.
 */
export function insertIntoComposer(text, files = [], { inline = false } = {}) {
    waitingInserts.push({ text, files, inline, for: store.state.conversationId });
    store.set((state) => ({
        sheet: null,
        composerInsert: { n: (state.composerInsert?.n ?? 0) + 1 },
    }));
}

/**
 * What `insertIntoComposer` put that no box took yet, in order, each for the conversation it was put in (null: put with
 * none open, for the next box that shows).
 */
let waitingInserts = [];

/**
 * Take, once, what `insertIntoComposer` put for `conversationId` that no box took yet: its files, and its text after
 * `current` (the box's words), or null for none. Null when nothing waits for it. `underQuote`: `current` ends in a quote
 * that is a piece, which inline text goes under: joined to its line, the quote would be plain text.
 */
export function takeInsert(current, conversationId, underQuote = false) {
    const forThis = (insert) => insert.for === conversationId || insert.for === null;
    const mine = waitingInserts.filter(forThis);

    if (mine.length === 0) {
        return null;
    }

    waitingInserts = waitingInserts.filter((insert) => !forThis(insert));
    let text = current;

    for (const insert of mine) {
        if (insert.text !== "") {
            const gap = !insert.inline ? "\n\n" : underQuote && text === current ? "\n" : " ";

            text =
                text.trim() === ""
                    ? insert.text
                    : `${text.replace(/\s+$/, "")}${gap}${insert.text}`;
        }
    }

    return {
        files: mine.flatMap((insert) => insert.files ?? []),
        text: mine.some((insert) => insert.text !== "") ? text : null,
    };
}

/**
 * Whether the conversation in the session's place is PiP's (as a board): as its view says, which comes before PiP's id
 * may, after a reload, or as PiP's id says.
 */
export const showsPip = (state = store.state) =>
    state.conversationId !== null &&
    (state.conversationId === state.pip?.id || state.view.conversation?.pip === true);

/** Reply to a passage of the conversation shown: on PiP's board, it is PiP's quote. */
export function quoteReply(text) {
    store.set((state) =>
        showsPip(state)
            ? { pipQuote: { text } }
            : { replyQuotes: [...state.replyQuotes, { text }] },
    );
}

/**
 * Take away `quote` from the box that holds it, never another one put there meanwhile: dismissed, or as a send takes it.
 * A send holds its quote while it goes, so no box shown again meanwhile offers it twice.
 */
export function dropQuote(quote) {
    if (!quote) {
        return;
    }

    if (store.state.replyQuotes.includes(quote)) {
        store.set((state) => ({ replyQuotes: state.replyQuotes.filter((each) => each !== quote) }));
    } else if (quote === store.state.pipQuote) {
        store.set({ pipQuote: null });
    }
}

/** A send to PiP that did not go gives its quote back, unless another took its place meanwhile. */
export function giveBackQuote(quote) {
    if (quote && store.state.pipQuote === null) {
        store.set({ pipQuote: quote });
    }
}

/**
 * Whether `part` of a message box (a file, the quote) is in `going`, what a send on its way holds. The rule, the same
 * in the session's box and PiP's: a send on its way locks what it sends (its words, files, and quote), which shows as
 * on its way and cannot be changed or removed, by a key, dictation, or a ×. The rest stays free: a file added
 * meanwhile, and in PiP's box, which empties as it sends, the next words.
 */
export const onItsWay = (going, part) => Boolean(part) && going?.includes(part) === true;

/** Open the chat to discuss a transcript message: the next chat message quotes it. */
export function discuss(entryId, text) {
    store.set((state) => ({
        chatQuote: { entryId, text },
        ...sheetChange({ type: "chat" }, state),
        drawer: false,
    }));
}

// Tell the server when this tab is hidden or shown: others see "away", and push notifications only reach hidden tabs. A
// embedder's window hidden in its tray, or minimized, counts as hidden (`pageVisible`).
let lastVisible = null;

function reportVisibility() {
    const visible = pageVisible();

    if (visible === lastVisible || !collab()) {
        return;
    }

    lastVisible = visible;
    api("visibility", { tab: TAB, visible }).catch(() => {});
}

onPageVisibility(reportVisibility);
store.subscribe((state) => {
    // Report again after each (re)connect: the server starts every new connection as visible.
    if (state.connection !== "open") {
        lastVisible = null;
    } else if (lastVisible === null && !pageVisible()) {
        reportVisibility();
    }
});

export function closeSheet() {
    store.set({ sheet: null });
}

/** Show the Running now board in the conversation's place (`running-board.js`), over whatever sheet was open. */
export function openRunning() {
    store.set({ board: "running", boardAgents: null, drawer: false, page: null, sheet: null });
}

// Per-person, per-conversation drafts survive reloads, including the automatic ones after a live edit.
export const drafts = {
    get: (id) => personStorage.get(`draft.${id ?? "home"}`) ?? "",
    set: (id, text) => personStorage.set(`draft.${id ?? "home"}`, text || null),
};
