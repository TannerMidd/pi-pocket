// The short notices at the edge of the screen: shown, held while a pointer is on them, and dismissed.
import { isNetworkError, NETWORK_ERROR_MESSAGE } from "./api-client.js";
import { store } from "./store-state.js";

/** The notices that announce chat messages, here or a mention elsewhere, by id: their session's. Reading its chat takes them down. */
export const chatNotices = new Map();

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

    const before = store.state.notices;
    const notices = kept([...before, { id, level, message, action, life }]);

    // One pushed out goes with its countdown.
    for (const gone of before.filter((notice) => !notices.includes(notice))) {
        clearTimeout(countdowns.get(gone.id)?.timer);
        countdowns.delete(gone.id);
        chatNotices.delete(gone.id);
    }

    store.set({ notices });
    countdowns.set(id, {
        left: life,
        since: Date.now(),
        timer: setTimeout(() => dismiss(id), life),
    });

    return id;
}

/** The newest three notices, and up to two errors among them: a burst of other notices does not push out what went wrong. */
function kept(notices) {
    const errors = notices.filter((notice) => notice.level === "error").slice(-2);
    const others = notices.filter((notice) => notice.level !== "error").slice(-(3 - errors.length));

    return notices.filter((notice) => errors.includes(notice) || others.includes(notice));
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
