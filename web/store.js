// App state, the server connection, and API calls. Components read `store.state` and re-render on `store.subscribe`.
// The state (`store-state.js`) and what works on it live in modules of their own: `api-client.js`, `notices.js`,
// `view-merge.js`, `view-cache.js`, `panel-state.js`, `people-state.js`, `actions.js`, `composer-state.js`, and
// `auth-flow.js`. This module keeps the account, the connection to the server, and the routes, and re-exports the rest:
// every other module imports the store from here. They load in the order imported below, which keeps the order of their
// store subscribers and listeners.
import {
    goHome,
    onRoute,
    popRoute,
    pushRoute,
    routeState,
    routeUnder,
    shownRoute,
} from "./back.js";
import { hostCan, onPageVisibility, pageVisible } from "./host.js";
import { familyPath, newFamilyVisit, restoreFamilyOpener, routeFamily } from "./family-route.js";
import { moment } from "./clock.js";
import { DEPTH } from "./depth-flags.js";
import * as disk from "./session-cache.js";
import { clearWidgetCopies } from "./widget-copies.js";
import { personStorage } from "./person-storage.js";
import { notesDrafts } from "./notes-drafts.js";
import { layoutPatch } from "./panel-layout.js";
import {
    emptyView,
    isUnread,
    keptReply,
    openId,
    opened,
    peopleFor,
    routeConversation,
    routeOver,
    setUnread,
    store,
    TAB,
    TRANSCRIPT_ROWS,
    transport,
    uid,
    workspaceOrder,
    worktreeReleasedOf,
} from "./store-state.js";
import { api, changingAccount, stopRequests } from "./api-client.js";
import { applyPane, paneVisit } from "./pane-views.js";
import { inPane } from "./pane-context.js";
import { attempt, chatNotices, dismiss, holdNotice, notify } from "./notices.js";
import {
    isLoaded,
    keptEach,
    kept,
    keptServer,
    loadedFrom,
    sameJson,
    serverClockOffset,
    setChanged,
    stillMoving,
} from "./view-merge.js";
import {
    closePeople,
    closeSheet,
    discuss,
    filesShown,
    firstLayout,
    layoutFor,
    openSheet,
    panelsBeside,
    peopleDocked,
    pipLayout,
    sheetChange,
    toggleNavigation,
} from "./panel-state.js";
import {
    applyChat,
    canSteer,
    canToggleTurns,
    chatLogShown,
    chatReadStored,
    collab,
    markChatRead,
    scoped,
    sessionUnread,
    setChatReadAt,
    typing,
} from "./people-state.js";
import {
    adopt,
    applyPipView,
    applyView,
    deviceView,
    dropFromDevice,
    forgetKept,
    haveOf,
    keepView,
    keptView,
    keptViews,
    knownFromPage,
    onDevice,
    readDevice,
    resumeViews,
    saveShown,
    stopDeviceCache,
    suspendViews,
    tidyDevice,
    usable,
    viewSynced,
    warmFromDevice,
} from "./view-cache.js";
import { actions, isRow, loadEarlier, revealEntry } from "./actions.js";
import {
    dropQuote,
    drafts,
    forgetInserts,
    giveBackQuote,
    insertIntoComposer,
    onItsWay,
    quoteReply,
    showsPip,
    takeInsert,
} from "./composer-state.js";
import { closeSignIn, handleAuth, signInAnswered } from "./auth-flow.js";

export {
    actions,
    api,
    attempt,
    canSteer,
    canToggleTurns,
    chatLogShown,
    chatReadStored,
    closePeople,
    closeSheet,
    closeSignIn,
    collab,
    discuss,
    dismiss,
    drafts,
    dropQuote,
    filesShown,
    giveBackQuote,
    holdNotice,
    insertIntoComposer,
    isLoaded,
    isRow,
    isUnread,
    loadedFrom,
    loadEarlier,
    markChatRead,
    notify,
    onItsWay,
    openId,
    openSheet,
    panelsBeside,
    peopleDocked,
    quoteReply,
    revealEntry,
    scoped,
    serverClockOffset,
    sessionUnread,
    setChatReadAt,
    setUnread,
    showsPip,
    signInAnswered,
    stillMoving,
    store,
    takeInsert,
    toggleNavigation,
    TRANSCRIPT_ROWS,
    typing,
    uid,
    viewSynced,
    workspaceOrder,
    worktreeReleasedOf,
};

// The modules above reach the connection through `transport`: they cannot import this module.
Object.assign(transport, { connect, reconnectNow });

const PERSON_KEY = "pocket.person";
const SIGNED_OUT_KEY = "pocket.signedOut";
// Also works when this browser blocks localStorage. No saved content travels on this channel.
const accountChannel =
    typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("pocket.account");
let signingOut = false;
let accountGeneration = 0;
let source;

/** Drop shown and pending previews before publishing another account or a different access scope. */
function forgetAccess() {
    suspendViews();
    forgetKept();
    shownEarly = null;
    store.set({ transcriptFrom: null, transcriptPlace: null, holding: null });
}

/**
 * Drop the old document's in-memory composers and requests before loading the cookie's current account: this page
 * again, or `to` (sign-out goes to the app's start).
 */
function reloadAccount(to) {
    // A late answer must not reload the still-valid cookie while sign-out is under way.
    if (changingAccount || signingOut) {
        return;
    }

    stopRequests();
    forgetAccess();
    personStorage.identify(null);
    notesDrafts.clear();
    forgetInserts();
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

    if (signedOut || known || shownEarly) {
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

    if (user?.accessStamp === null) {
        reloadAccount();

        return false;
    }

    const person = user?.id ?? null;

    if (store.state.me !== undefined && (store.state.me?.id ?? null) !== person) {
        reloadAccount();

        return false;
    }

    personStorage.identify(person);
    void clearWidgetCopies(person);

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
        stopDeviceCache();
        forgetAccess();
        dispatchEvent(new Event("pocket:signedOut"));

        try {
            localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()));
        } catch {
            // Storage refused: the other tabs find out at their next request.
        }

        try {
            await Promise.all([disk.clear().catch(() => {}), clearWidgetCopies()]);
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

addEventListener("storage", (event) => {
    if (event.key === SIGNED_OUT_KEY) {
        stopDeviceCache();
        forgetAccess();
        void clearWidgetCopies();
        dispatchEvent(new Event("pocket:signedOut"));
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
 * When this tab asked for the hello its new connection brings first (`fitClock`): the server reads its clock after
 * that. Undefined for a hello the server sends of itself, or after a stream reconnects by itself.
 */
let helloAsked;
/** Monotonic count of accepted server `hello` snapshots, incremented even when `keptServer` retains identity. */
let helloSeq = 0;

export function helloRevision() {
    return helloSeq;
}

/** Who hears extensions' events: `extension-ui.js`, which imports this module and so cannot be imported here. */
const extensionListeners = new Set();

/** A direct response to a message from this tab. Only live-apply.js chooses anything in this browser. */
let customizationListener;

export function onCustomization(listener) {
    customizationListener = listener;
}

/** Who hears the events of open widgets: `widget-live.js`, which imports this module. */
let widgetListener = null;

export function onWidget(listener) {
    widgetListener = listener;
}

/** Who hears live record invalidations: `record-live.js`, which imports this module. */
let recordsListener = null;

export function onRecords(listener) {
    recordsListener = listener;
}

/**
 * The live queries' module (`record-watch.js`), loaded with the first `records.delta`: it imports this module, so a
 * static import would run it before this one. One promise keeps the events in the order they came.
 */
let recordWatch;

function queryEvent(event) {
    recordWatch ??= import("./record-watch.js");
    void recordWatch.then(({ receiveQueryEvent }) => receiveQueryEvent(event));
}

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

// An update pauses the live-edit watcher. Compare each connection's release with the one that answered `/api/me`
// at boot, not the session cache build (which also changes when extensions change how they present inputs).
let pageVersion;
let releaseTimer;

function refreshForRelease(version) {
    clearTimeout(releaseTimer);
    pageVersion ??= version;

    if (inPane || !version || version === pageVersion || !pageVisible()) {
        return;
    }

    const whenIdle = () => {
        const state = store.state;

        // The next connection checks again. Never navigate a disconnected tab to a browser error page.
        if (
            !source ||
            state.connection !== "open" ||
            !state.me ||
            changingAccount ||
            signingOut ||
            !pageVisible()
        ) {
            return;
        }

        // Let the update sheet and its outcome notice finish. On desktop an empty composer gets focus automatically.
        if (
            !navigator.onLine ||
            source.silent?.(1.5) ||
            state.sheet ||
            state.auth ||
            // Switching sessions can unmount a composer before its send receipt arrives.
            state.composerSending ||
            state.pipDraftBusy ||
            state.pipQuote ||
            state.notices.length ||
            document.activeElement?.matches(
                "input, textarea:not(.composer textarea), [contenteditable], iframe",
            ) ||
            document.querySelector(
                ".composer.filled, .composer.sending, .mic-button.listening, .assistant-overlay",
            )
        ) {
            releaseTimer = setTimeout(whenIdle, 1000);

            return;
        }

        // Even if /api/me and the stream keep reaching different releases, try only once per target in this tab.
        const key = "pocket.reloadedFor";

        try {
            if (sessionStorage.getItem(key) === version) {
                return;
            }

            sessionStorage.setItem(key, version);
        } catch {
            // Without a loop guard, leave the reload to the person.
            return;
        }

        location.reload();
    };

    releaseTimer = setTimeout(whenIdle, 1000);
}

onPageVisibility(() => refreshForRelease(store.state.server?.pocketVersion));

/** What the server sends, by event name. Both transports deliver the same events. */
const handlers = {
    // Sent again on each connect, mostly as it was: what is the same keeps its identity (`kept`).
    hello: (data, generation) => {
        if (!acceptPerson(data.user, generation)) {
            return;
        }

        helloSeq++;
        refreshForRelease(data.server?.pocketVersion);
        const state = store.state;
        // Only a new connection's first hello answers this tab's asking; any later one, the server sent of itself.
        const asked = helloAsked;

        helloAsked = undefined;

        // A server that runs other code sends entries otherwise; and this person's rights may have changed (a role, the
        // sessions shared with them), or another person signed in: what this tab kept goes, and the view it shows is not
        // kept when it leaves. A restart with the same code keeps it all.
        const changed = state.me && state.me.accessStamp !== data.user.accessStamp;
        const reattach = changed && state.connection === "open" && state.view.conversation != null;

        if (changed) {
            forgetAccess();
        } else if (
            (state.server != null && data.server?.build !== state.server.build) ||
            (state.me && !state.me.accessStamp && !sameJson(state.me, data.user))
        ) {
            forgetKept();
        }

        resumeViews();
        tidyDevice(data.user, data.server);

        if (data.connection !== undefined) {
            paneVisit(data.connection, state.conversationId);
        }

        setChanged({
            me: kept(state.me, data.user),
            users: keptEach(state.users, data.users),
            folderFavorites: kept(state.folderFavorites, data.folderFavorites ?? []),
            workspaces: kept(state.workspaces, data.workspaces ?? null),
            widgetLayouts: data.widgetLayouts === true,
            models: kept(state.models, data.models),
            guard: kept(state.guard, data.guard),
            server: keptServer(state.server, data.server, asked),
            // Every theme folder (`theme.js`): an older server lists none.
            themeList: kept(state.themeList, Array.isArray(data.themes) ? data.themes : []),
            // This connection's id, which peek lists name (`peeks.js`). `GET /api/me` answers without one.
            ...(data.connection === undefined ? {} : { streamId: data.connection }),
        });

        if (reattach) {
            connect();

            return;
        }

        connected();

        // The sessions used last, from the device into memory, once the page settles: after a reload they open at once.
        if (!inPane) {
            setTimeout(() => void warmFromDevice(), 1500);
        }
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
    workspaces: (workspaces) =>
        setChanged({ workspaces: kept(store.state.workspaces, workspaces) }),
    // Looks at sessions on this person's devices (`seen.js`). Not a session event: it holds while the tab switches.
    seen: (looks) => store.set({ seenRemote: { ...store.state.seenRemote, ...looks } }),
    layouts: (layoutRevision) => store.set({ layoutRevision }),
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
            paneVisit(store.state.streamId, data.conversationId, data.seq);
        }
    },
    pane: applyPane,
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
    customization: (data) => customizationListener?.(data),
    // An event of a widget this tab has open (`widget-live.js`).
    widget: (data) => widgetListener?.(data),
    // A payload-free invalidation for watched extension records (`record-live.js`).
    records: (data) => recordsListener?.(data),
    // A change of a live record query (`record-watch.js`), only while the depth flag `recordsV2` is on.
    ...(DEPTH.recordsV2 && { "records.delta": queryEvent }),
    sharing: () => window.dispatchEvent(new Event("pocket:sharing")),
    "session-access": (user, generation) => {
        if (acceptPerson(user, generation) && user.accessStamp !== store.state.me?.accessStamp) {
            forgetAccess();
            store.set({ me: user });
            connect();
        }
    },
    // An event an extension module sent its browser module (`extension-ui.js`).
    ext: (data) => {
        for (const listener of extensionListeners) {
            listener(data);
        }
    },
    // A notice may link to a conversation, such as a mention elsewhere: tapping it goes there.
    notice: (data) => {
        // Broadcast notices already reach the outer tab. Keep local errors and session reviews here.
        if (inPane && (data.global || data.link?.sheet === "chat")) {
            return;
        }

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
    // Provider sign-in is account-wide. Only the outer tab should ask for an answer.
    auth: (data) => !inPane && handleAuth(data),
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
    if (source) {
        source.close();
        suspendViews();
    }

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

// Keep a separate address for a pending app change across a reload. A new window can inherit
// sessionStorage: give a normal navigation its own address. TAB still names only this page.
const appTab = (() => {
    // Same-origin frames share sessionStorage. Never adopt or overwrite the outer tab's address.
    if (inPane) {
        return TAB;
    }

    try {
        const navigation = performance.getEntriesByType("navigation")[0]?.type;
        const saved = sessionStorage.getItem("pocket.appTab");

        if (
            saved &&
            (navigation === "reload" || navigation === "back_forward" || document.wasDiscarded)
        ) {
            return saved;
        }

        sessionStorage.setItem("pocket.appTab", TAB);
    } catch {
        // This page can still reconnect or come back to a session.
    }

    return TAB;
})();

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

    const changes = store.state.me?.role === "owner" ? `&appTab=${encodeURIComponent(appTab)}` : "";

    return `tab=${encodeURIComponent(TAB)}&p=${PROTOCOL}${session}${resume}${embedder}${changes}`;
}

let accountCover = null;

/** Whether the app's own account check covers the page. */
export const accountCovered = () => accountCover !== null;

let accountRequest = null;
let accountRetry;
let accountFailures = 0;

/** Cover a frozen page until the server confirms whose cookie the browser has now. */
function coverAccount() {
    if (accountCover !== null) {
        return;
    }

    const cover = document.createElement("dialog");

    accountCover = cover;
    cover.className = "account-cover";
    cover.setAttribute("aria-labelledby", "account-check-status");
    cover.innerHTML = `<div class="plain">
        <p id="account-check-status" role="status">Checking who is signed in…</p>
        <button type="button">Retry</button>
    </div>`;
    cover.addEventListener("cancel", (event) => event.preventDefault());
    // Escape or Back closes a modal dialog in spite of `cancel` when the page had no user activation since the last
    // time: it opens again while the check goes on.
    cover.addEventListener("close", () => {
        if (accountCover === cover && cover.isConnected) {
            cover.showModal();
        }
    });
    cover.querySelector("button").addEventListener("click", () => void restoreAccount());
    document.documentElement.toggleAttribute("data-account-check", true);
    document.body.append(cover);
    cover.showModal();
}

function uncoverAccount() {
    const cover = accountCover;

    accountCover = null;
    cover?.close();
    cover?.remove();
    document.documentElement.removeAttribute("data-account-check");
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

        if (hello.user.accessStamp !== store.state.me?.accessStamp) {
            forgetAccess();
        }

        accountFailures = 0;
        uncoverAccount();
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
            await clearWidgetCopies();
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

    if (inPane && !event.persisted) {
        stopRequests();
    }

    if (event.persisted) {
        suspendViews();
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

        // Headers and the first ping precede authorization. Only hello may reopen the connection.
        streamRetries = 0;
    };

    events.onerror = async () => {
        if (source !== connection) {
            return;
        }

        suspendViews();
        store.set({ connection: "closed" });

        // Switched on this connection since it opened (`show`): the browser's retry would ask for the session its address
        // names. A new connection names the one shown; it hears a 401 as this one does.
        if (named !== store.state.conversationId) {
            connect();

            return;
        }

        // EventSource retries by itself. Do not let a late answer undo a newer hello.
        const askedAt = helloSeq;

        try {
            const hello = await api("me");

            if (
                source === connection &&
                askedAt === helloSeq &&
                acceptPerson(hello.user, generation) &&
                hello.user.accessStamp !== store.state.me?.accessStamp
            ) {
                forgetAccess();
            }
        } catch (error) {
            if (error.status === 401 && source === connection && askedAt === helloSeq) {
                connection.close();
                forgetAccess();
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
const SESSION_EVENTS = new Set([
    "view",
    "chat",
    "notes",
    "presence",
    "browser",
    "missing",
    "customization",
]);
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
                    forgetAccess();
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
                    if (session !== null) {
                        suspendViews();
                        store.set({ connection: "connecting" });
                    }

                    // A new session (first poll, or the server restarted): it starts with hello and a full view. The
                    // server made that session, and read the hello's clock, after this request went out.
                    session = data.session;
                    // A replacement poll session can arrive without a change from closed to open.
                    lastVisible = null;
                    ack = 0;
                    helloAsked = asked;
                    // It named the session shown when it was asked: a switch still on its way went to the old one.
                    switching = null;
                    switchSeq++;
                    fresh = true;
                }

                // A resumed poll session sends no new hello. The reload timer may have stopped while offline.
                if (failures > 0 && !fresh) {
                    refreshForRelease(store.state.server?.pocketVersion);
                }

                failures = 0;

                for (const item of data.events) {
                    if (stopped || source !== connection) {
                        return;
                    }

                    if (item.seq <= ack) {
                        continue;
                    }

                    ack = item.seq;

                    if (handlers[item.event]) {
                        heard(item.event, item.data, handlers[item.event], generation);
                    }
                }

                if (!fresh && !stopped && source === connection) {
                    connected();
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
        shownRoute() !== path ||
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
        historyMeta: null,
        missing: null,
        drawer: false,
        ...sheetChange(sheet, state),
    }));
    showKept(conversationId);
}

/**
 * Home, or a phone's session list: back past the sessions opened from it, as a phone's back would go, or to it in this
 * session's place when history does not lead there.
 */
export const toSessions = () => goHome(() => navigate(null, { replace: true }));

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
            historyMeta: null,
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
        const onDisk = id === null || inPane ? undefined : readDevice(id);
        const answer = api("me");

        // Never fall back to page facts if /api/me already authenticated someone or refused the cookie
        // while IndexedDB opened. A network failure can still leave a valid offline preview.
        let answered = false;

        void answer.then(
            () => {
                answered = true;
            },
            (error) => {
                answered = error.status === 401;
            },
        );
        const cached = await onDisk;
        const known =
            answered || generation !== accountGeneration || changingAccount
                ? null
                : knownFromPage();

        if (known) {
            tidyDevice(known.user, { ...known, deviceCache: true });
        }

        const early = known && adopt(id, cached, { me: known.user, server: known });

        if (early) {
            shownEarly = { id, cached };
        }

        store.set(early ?? {});
        // Let App's queued render replace the static boot screen before revealing a checked transcript.
        queueMicrotask(() => document.getElementById("app")?.removeAttribute("hidden"));
        const hello = await answer;

        if (!acceptPerson(hello.user, generation)) {
            return;
        }

        // Validate the original record before subscribers learn who signed in. This also covers a
        // preview retained on a previous offline attempt, even if the tab has since left that session.
        const shown = early ? { id, cached } : retained;

        if (shown && !usable(shown.cached, shown.id, { me: hello.user, server: hello.server })) {
            forgetAccess();
        }

        resumeViews();
        tidyDevice(hello.user, hello.server);
        helloSeq++;
        pageVersion ??= hello.server?.pocketVersion;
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

        if (store.state.view.conversation == null) {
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
            forgetAccess();
            personStorage.clear();
            await clearWidgetCopies();
        }

        store.set({ me: error.status === 401 ? null : undefined });
        queueMicrotask(() => document.getElementById("app")?.removeAttribute("hidden"));

        if (error.status !== 401) {
            notify("error", `Server unreachable: ${error.message}`);
            setTimeout(start, 3000);
        }
    }
}

// Tell the server when this tab is hidden or shown: others see "away", and push notifications only reach hidden tabs. A
// embedder's window hidden in its tray, or minimized, counts as hidden (`pageVisible`).
let lastVisible = null;

function reportVisibility() {
    const visible = pageVisible();

    // While connecting, a report can reach only the old stream. Read the page again on open.
    if (store.state.connection !== "open" || visible === lastVisible || !collab()) {
        return;
    }

    lastVisible = visible;
    api("visibility", { tab: TAB, visible }).catch(() => {});
}

onPageVisibility(reportVisibility);
store.subscribe((state) => {
    if (state.connection !== "open") {
        lastVisible = null;
    } else if (lastVisible === null) {
        reportVisibility();
    }
});
