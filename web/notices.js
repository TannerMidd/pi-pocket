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
 * offers something or says what went wrong. A labeled action (Undo) keeps its place even when more notices arrive.
 */
export function notify(level, message, action, label) {
    const id = nextNotice++;
    const life = level === "error" ? 9000 : action ? 7000 : 4500;

    const before = store.state.notices;
    const notices = kept([...before, { id, level, message, action, label, life }]);

    for (const gone of before.filter((notice) => !notices.includes(notice))) {
        clearTimeout(countdowns.get(gone.id)?.timer);
        countdowns.delete(gone.id);
        chatNotices.delete(gone.id);
    }

    // Only a notice on screen starts its clock. A sheet or another notice can keep it waiting.
    countdowns.set(id, { left: life, timer: null });
    store.set({ notices });

    return id;
}

function kept(notices) {
    const errors = notices.filter((notice) => notice.level === "error").slice(-2);
    const others = notices
        .filter((notice) => !notice.label && notice.level !== "error")
        .slice(-(3 - errors.length));

    // An Undo belongs to a local action. A burst of messages must not discard it.
    return notices.filter(
        (notice) => notice.label || errors.includes(notice) || others.includes(notice),
    );
}

/** Pause or resume a notice and return the time left for its countdown line. */
export function holdNotice(id, held) {
    const countdown = countdowns.get(id);

    if (!countdown || held === (countdown.timer === null)) {
        return countdown?.left;
    }

    if (held) {
        clearTimeout(countdown.timer);
        countdown.timer = null;
        countdown.left -= performance.now() - countdown.since;
    } else {
        countdown.since = performance.now();
        countdown.left = Math.max(countdown.left, 1000);
        countdown.timer = setTimeout(() => dismiss(id), countdown.left);
    }

    return countdown.left;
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
