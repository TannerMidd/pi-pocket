// What this person has seen: when they last looked at each session, by the server's clock, so a run that ended since
// is new. Peek tiles show those sessions, and the session list's squares turn solid for them. Opening a session is
// looking at it, and so is having it open in sight when its run ends.
//
// Kept in localStorage, and shared with the person's other devices through the server, which keeps it in memory beside
// the run ends it is compared with (`src/server/seen.ts`). Each look this tab makes goes to the server a moment later,
// with the others made by then (`POST /api/seen`), and waits across a reload until the server has it; a look from
// another device (`seen` events, `seenRemote`) that is later than this browser's becomes its own. A look only grows, so
// a late or repeated one does no harm. `since`, Undo of "Mark all read", and the marks of Mark unread stay this
// browser's own.
import { onPageVisibility, pageVisible } from "./host.js";
import { personStorage } from "./person-storage.js";
import { api, serverClockOffset, store } from "./store.js";

/** Each session's seen mark is a key of its own, so tabs that mark different sessions at once keep both. */
const SEEN_PREFIX = "pocket.peekSeen.";
/** Marks older than this are forgotten: the run they saw is long over, and the server has likely restarted since. */
const SEEN_KEEP_MS = 30 * 24 * 60 * 60_000;
const SINCE_KEY = "pocket.peekSince";

const hidden = () => !pageVisible();

/** The server's time now: runs end by the server's clock, which each hello gives (`serverClockOffset`). */
const serverNow = () => Date.now() + serverClockOffset();

/** A time the server took (its clock), on this device's clock: a phone set a few minutes off still counts right. */
export const fromServer = (ms) => ms - serverClockOffset();

function readSeen() {
    const seen = {};

    for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        const at = key?.startsWith(SEEN_PREFIX) ? Number(localStorage.getItem(key)) : 0;

        if (at > 0) {
            seen[key.slice(SEEN_PREFIX.length)] = at;
        }
    }

    return seen;
}

for (const [id, at] of Object.entries(readSeen())) {
    if (Date.now() - at > SEEN_KEEP_MS) {
        localStorage.removeItem(SEEN_PREFIX + id);
    }
}

/** Runs that ended before this browser first had these marks are old news. The server's time; null until it said. */
let since = Number(localStorage.getItem(SINCE_KEY)) || null;

store.set({ peekSeen: readSeen() });

/**
 * Sessions whose look Undo put back in this browser, and the look it took back: a look from another device that is not
 * later than that stays out, so Undo holds on this device until the page loads again.
 */
const undone = new Map();

// Another tab of this browser marked a session seen (or cleared the storage). Only Undo lowers a mark: what it took
// back stays out here too when the server tells of it later.
addEventListener("storage", (event) => {
    if (event.key?.startsWith(SEEN_PREFIX)) {
        const took = Number(event.oldValue) || 0;
        const id = event.key.slice(SEEN_PREFIX.length);

        if ((Number(event.newValue) || 0) < took) {
            undone.set(id, Math.max(undone.get(id) ?? 0, took));
        }
    }

    if (event.key === null || event.key.startsWith(SEEN_PREFIX)) {
        store.set({ peekSeen: readSeen() });
    }
});

/** How long a look waits to go to the server, so a quick run of looks (switching through sessions) is one request. */
const SEND_AFTER_MS = 1000;
/** The most looks one request carries (the server's `MAX_SEEN_ITEMS`). */
const MAX_SENT = 500;

/** Looks this tab made that are not sent yet, by session id. */
const outgoing = new Map();
let sendTimer = null;

/** The server takes whole milliseconds; the clock's offset can leave a fraction, which is cut (never below a run's end). */
function addOutgoing(id, at) {
    outgoing.set(String(id), Math.max(outgoing.get(String(id)) ?? 0, Math.floor(at)));
}

/**
 * Looks not yet taken by the server, kept for this person across a reload, by session id: a page closed while offline
 * sends them when it loads again. Every tab of the browser shares them.
 */
const UNSENT_KEY = "seen.unsent";

/** Change the looks kept across a reload. Nothing is kept until the server said who this is. */
function changeUnsent(change) {
    let kept;

    try {
        kept = JSON.parse(personStorage.get(UNSENT_KEY) ?? "{}");
    } catch {
        kept = {};
    }

    if (kept === null || typeof kept !== "object") {
        kept = {};
    }

    change(kept);
    personStorage.set(UNSENT_KEY, Object.keys(kept).length > 0 ? JSON.stringify(kept) : null);

    return kept;
}

/** Keep what waits to be sent across a reload too. */
const keepOutgoing = () =>
    changeUnsent((kept) => {
        for (const [id, at] of outgoing) {
            kept[id] = Math.max(Number(kept[id]) || 0, at);
        }
    });

/** The server took these looks, or refused them: they need not wait any more, unless a later look of the same came. */
const settle = (items) =>
    changeUnsent((kept) => {
        for (const { id, at } of items) {
            if ((Number(kept[id]) || 0) <= at) {
                delete kept[id];
            }
        }
    });

/**
 * Send the looks that wait. Looks that a network failure or a server error kept from it wait for the next look, the
 * next connection, or the next page load; a refusal lets them go. With `keepalive`, the request goes on after the page
 * goes.
 */
function sendLooks(keepalive = false) {
    clearTimeout(sendTimer);
    sendTimer = null;

    if (outgoing.size === 0 || !store.state.me) {
        return;
    }

    const items = [...outgoing].map(([id, at]) => ({ id: Number(id), at }));

    outgoing.clear();

    for (let from = 0; from < items.length; from += MAX_SENT) {
        const part = items.slice(from, from + MAX_SENT);

        api("seen", { items: part }, { keepalive }).then(
            () => settle(part),
            (error) => {
                if (error?.status !== 0 && !(error?.status >= 500)) {
                    settle(part);

                    return;
                }

                for (const { id, at } of part) {
                    // A look that Undo put back while the request was on its way stays here.
                    if (at > (undone.get(String(id)) ?? 0)) {
                        addOutgoing(id, at);
                    }
                }
            },
        );
    }
}

const sendSoon = () => {
    sendTimer ??= setTimeout(sendLooks, SEND_AFTER_MS);
};

/**
 * Looks from the person's other devices that are later than this browser's become its own; nothing goes back. Only the
 * looks that came now: one taken or left out before stays as it is, so an Undo in another tab here holds too.
 */
function takeRemote(remote, before) {
    const changed = {};

    for (const [id, at] of Object.entries(remote)) {
        if (at === before?.[id]) {
            continue;
        }

        const key = SEEN_PREFIX + id;
        const have = Math.max(Number(localStorage.getItem(key)) || 0, undone.get(id) ?? 0);

        if (at > have) {
            localStorage.setItem(key, String(at));
            changed[id] = at;
        }
    }

    if (Object.keys(changed).length > 0) {
        store.set({ peekSeen: { ...store.state.peekSeen, ...changed } });
    }
}

/**
 * Remember that this person looked at sessions now: a run that ended before is no longer new, here and, a moment later,
 * on their other devices. One change to the store for all of them, and none when their marks are as they were (each
 * change draws the whole app).
 */
export function markSeen(...ids) {
    const changed = {};

    for (const id of ids) {
        const key = SEEN_PREFIX + id;
        const ended = store.state.sessions.find((session) => session.id === id)?.endedAt ?? 0;
        // The latest look counts, whichever tab made it; the run's own end counts too, in case the clocks disagree.
        const at = Math.max(Number(localStorage.getItem(key)) || 0, serverNow(), ended);

        localStorage.setItem(key, String(at));
        addOutgoing(id, at);

        if (store.state.peekSeen?.[id] !== at) {
            changed[id] = at;
        }
    }

    if (Object.keys(changed).length > 0) {
        store.set({ peekSeen: { ...store.state.peekSeen, ...changed } });
    }

    if (ids.length > 0) {
        keepOutgoing();
        sendSoon();
    }
}

export function seenSnapshot(ids) {
    return Object.fromEntries(ids.map((id) => [id, store.state.peekSeen?.[id] ?? 0]));
}

/**
 * With `expected`, only looks still as the marking left them go back: a session looked at since stays seen. What goes
 * back stays on this device: a look not sent yet is not sent, and one the server already has does not come back here
 * until the page loads again.
 */
export function restoreSeen(snapshot, expected) {
    const peekSeen = { ...store.state.peekSeen };
    const back = new Set();

    for (const [id, at] of Object.entries(snapshot)) {
        const now = Number(localStorage.getItem(SEEN_PREFIX + id)) || 0;

        if (expected !== undefined && now !== (expected[id] ?? 0)) {
            continue;
        }

        back.add(Number(id));
        outgoing.delete(String(id));
        // The look undone can be ahead of this tab's idea of the server's clock: it counts the run's end too.
        undone.set(String(id), Math.max(serverNow(), now));

        if (at > 0) {
            localStorage.setItem(SEEN_PREFIX + id, String(at));
            peekSeen[id] = at;
        } else {
            localStorage.removeItem(SEEN_PREFIX + id);
            delete peekSeen[id];
        }
    }

    changeUnsent((kept) => {
        for (const id of back) {
            delete kept[id];
        }
    });
    store.set({ peekSeen });

    return back;
}

/**
 * A session whose run ended since this browser last had it open. A run older than the marks are kept counts as seen:
 * its mark may be gone, with the server up all that time.
 */
export function finishedUnseen(session, state = store.state) {
    return (
        since !== null &&
        !session.busy &&
        session.endedAt !== undefined &&
        serverNow() - session.endedAt < SEEN_KEEP_MS &&
        session.endedAt > Math.max(since, state.peekSeen?.[session.id] ?? 0)
    );
}

/** What `finishedUnseen` depends on besides the state: a memo of it keys on this too. */
export const seenSince = () => since;

let previous = store.state.conversationId;
let lastRemote = store.state.seenRemote;
let lastConnection = store.state.connection;
/** Whether this page took up the looks an earlier page left unsent: once, when the server said who this is. */
let resumed = false;
/** When the open session's last run ended, as this tab last marked it seen. */
let openEnded;
let lastServer;

/** A run that ends while its session is open in sight is seen as it ends. */
function seeOpen(state) {
    const id = state.conversationId;
    const ended = state.sessions.find((session) => session.id === id)?.endedAt;

    if (id !== null && ended !== undefined && ended !== openEnded && !hidden()) {
        openEnded = ended;
        markSeen(id);
    }
}

store.subscribe((state) => {
    if (state.seenRemote !== lastRemote) {
        const before = lastRemote;

        lastRemote = state.seenRemote;
        takeRemote(lastRemote, before);
    }

    if (state.me && !resumed) {
        resumed = true;

        keepOutgoing();

        const kept = changeUnsent((each) => {
            for (const [id, at] of Object.entries(each)) {
                if (!(at > (undone.get(id) ?? 0)) || Date.now() - fromServer(at) > SEEN_KEEP_MS) {
                    delete each[id];
                }
            }
        });

        for (const [id, at] of Object.entries(kept)) {
            addOutgoing(id, at);
        }

        if (outgoing.size > 0) {
            sendSoon();
        }
    }

    // Looks kept back by a failure, or made before the server said who this is, go once it is there again.
    if (state.connection !== lastConnection) {
        lastConnection = state.connection;

        if (state.connection === "open" && outgoing.size > 0) {
            sendSoon();
        }
    }

    if (state.server !== lastServer) {
        lastServer = state.server;

        if (typeof state.server?.now === "number" && since === null) {
            since = state.server.now;
            localStorage.setItem(SINCE_KEY, String(since));
        }
    }

    // Leaving a session sees it as it was left; opening one sees it.
    if (state.conversationId !== previous) {
        const left = previous;

        previous = state.conversationId;
        openEnded = undefined;
        markSeen(...[left, state.conversationId].filter((id) => id !== null));
    }

    seeOpen(store.state);
});

onPageVisibility(() => {
    if (hidden()) {
        sendLooks(true);
    } else {
        seeOpen(store.state);
    }
});
addEventListener("pagehide", () => sendLooks(true));
