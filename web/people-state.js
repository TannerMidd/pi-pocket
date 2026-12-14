// People in a session: who may steer, how far this browser has read each session's chat, the chat's messages as they
// come, and typing.
import { CHAT_READ_PREFIX, readChatReads, store } from "./store-state.js";
import { api } from "./api-client.js";
import { chatNotices, dismiss, notify } from "./notices.js";
import { kept, setChanged } from "./view-merge.js";
import { openSheet } from "./panel-state.js";

const CHAT_LIMIT = 500;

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

export function markChatRead() {
    const { chat, chatRead, conversationId } = store.state;

    if (document.visibilityState === "hidden") {
        return;
    }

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

// Live chat message ids arrived via delta (`!data.full`) while a visible chat log is mounted.
let liveChat = { conversationId: null, ids: new Set() };

export function isLiveChat(conversationId, messageId) {
    return liveChat.conversationId === conversationId && liveChat.ids.has(messageId);
}

export function applyChat(data) {
    const state = store.state;

    if (data.conversationId !== state.conversationId) {
        return;
    }

    const known = new Set(data.full ? [] : state.chat.map((message) => message.id));
    const added = data.messages.filter((message) => !known.has(message.id));

    if (data.full || liveChat.conversationId !== data.conversationId) {
        liveChat = { conversationId: data.conversationId, ids: new Set() };
    } else if (chatLogs > 0 && document.visibilityState !== "hidden") {
        if (liveChat.ids.size > CHAT_LIMIT) {
            liveChat.ids.clear();
        }

        for (const message of added) {
            liveChat.ids.add(message.id);
        }
    }

    // A repeated activity line comes again with its new time: it replaces the copy here, in its place.
    const changed = new Map(
        data.messages.filter((message) => known.has(message.id)).map((m) => [m.id, m]),
    );
    const kept =
        changed.size === 0
            ? state.chat
            : state.chat.map((message) => changed.get(message.id) ?? message);

    store.set({ chat: (data.full ? data.messages : [...kept, ...added]).slice(-CHAT_LIMIT) });

    if (chatLogs > 0 && document.visibilityState !== "hidden") {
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

let chatLogs = 0;

document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
        liveChat.ids.clear();
    } else if (chatLogs > 0 && document.visibilityState === "visible") {
        markChatRead();
    }
});

// Call from a layout effect: a passive cleanup runs a frame late, and a message in between would count as read.
export function chatLogShown() {
    chatLogs++;

    return () => {
        chatLogs--;

        if (chatLogs === 0) {
            liveChat = { conversationId: null, ids: new Set() };
        }
    };
}
