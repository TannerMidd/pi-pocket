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

    // One pushed out goes with its countdown, which a held one (waiting behind "+N more") would keep for good.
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

/** The newest four notices, and every error up to eight: a burst of other notices does not push out what went wrong. */
function kept(notices) {
    const errors = notices.filter((notice) => notice.level === "error").slice(-8);
    const others = notices.filter((notice) => notice.level !== "error").slice(-4);

    return notices.filter((notice) => errors.includes(notice) || others.includes(notice));
}

/** How long a notice has left, in milliseconds: its countdown line starts from there when it shows again. */
export function noticeLeft(id) {
    const countdown = countdowns.get(id);

    if (!countdown) {
        return 0;
    }

    return countdown.timer === null
        ? countdown.left
        : Math.max(0, countdown.left - (Date.now() - countdown.since));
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

/** The most notices that show at once (two on a phone, over its session list). The rest wait behind "+N more". */
export const NOTICES_SHOWN = 3;
export const NOTICES_SHOWN_PHONE = 2;

/** The bars at the top of the screen that a notice must leave clear: titles, tabs, Back, Close, and search fields. */
const CHROME = [
    "header:not(.scroller *, .notices *)",
    ".sessions-head",
    ".session-tabs",
    "label.search",
    ".drawer-pin",
    ".ft-tools",
    ".launcher-input",
    ".launcher-types",
    // Home on a wide screen has no top bar: its Menu, its actions, and the heading of its recent sessions.
    ".splash-menu",
    ".splash-actions",
    ".splash-heading",
    // Running now and Subagents: the search under their title, and their filters.
    ".board-search-row",
    ".board-legend",
    // The Design canvas: its device picker and its tabs, under the panel's own header.
    ".dsn-bars",
].join(", ");

const GAP = 6;
// The layout with sheets from the bottom edge (`BOTTOM_SHEETS` in ui.js, which imports this module through store.js).
const BOTTOM_SHEETS = matchMedia("(max-width: 699px)");
const HOVER = matchMedia("(hover: hover)");
// Room for one short notice and the gap below it.
const ROOM_MIN = 56;

/** The "+N more" button and the gap above it. */
export const MORE_H = 40;

/** The element at a point, past the notices themselves. */
function reachable(stack, element, rect) {
    const x = rect.left + rect.width / 2;
    const y = rect.top + Math.min(rect.height / 2, 20);
    const hit = document.elementsFromPoint(x, y).find((each) => !stack.contains(each));

    return Boolean(hit && element.contains(hit));
}

/**
 * Where the notices go: over the middle of the conversation's pane, beside a sheet or a panel that docks next to it,
 * and in the first gap below the bars at the top that a person can reach. A bar behind a sheet's scrim does not count:
 * a phone's notices then go above the sheet. Sets `--notice-top`, `--notice-left`, `--notice-width`, and
 * `--notice-room` on the stack, and returns the room in pixels.
 */
export function placeNotices(stack) {
    const width = innerWidth;
    const height = visualViewport?.height ?? innerHeight;
    const pane = document.querySelector(".pane");
    const box = pane?.getBoundingClientRect();
    // Under an overlay (Assistant mode, a phone's sheet) the pane may have moved aside: the screen is what is left.
    const paneReached = Boolean(box && box.width > 0 && reachable(stack, pane, box));
    let [left, right] = paneReached ? [box.left, box.right] : [0, width];
    // A modal sheet: its scrim covers the pane, in the layout with no bottom sheets. One notice shows at a time, with
    // "+N more" beside it: above the sheet when it fits there, else under the sheet's title row.
    const sheet =
        paneReached || BOTTOM_SHEETS.matches
            ? null
            : [...document.querySelectorAll(".sheet")].at(-1);
    const modal = sheet?.getBoundingClientRect();

    if (modal && modal.height > 0) {
        const notice = stack.querySelector(".notice:not([hidden], .leaving)");
        // Where a pointer can hover, a long message takes one cut line above the sheet (style.css): one line is enough.
        const tall =
            notice && (!HOVER.matches || stack.dataset.over === "sheet") ? notice.offsetHeight : 44;
        const above = 4 + tall < modal.top;
        const top = above
            ? 4
            : (sheet.querySelector(".sheet-head")?.getBoundingClientRect().bottom ?? modal.top) +
              GAP;

        stack.dataset.over = "sheet";
        stack.dataset.place = above ? "above" : "under";
        stack.style.setProperty("--notice-top", `${Math.round(top)}px`);
        stack.style.setProperty("--notice-left", `${Math.round(width / 2)}px`);
        stack.style.setProperty("--notice-width", `${Math.round(Math.min(width - 40, 760))}px`);

        const room = Math.max(Math.round(above ? modal.top - GAP - top : height * 0.4), 0);

        stack.style.setProperty("--notice-room", `${room}px`);

        return room;
    }

    delete stack.dataset.over;
    delete stack.dataset.place;

    // Only a sheet that docks beside a pane a person can reach moves the notices aside.
    for (const sheet of paneReached ? document.querySelectorAll(".sheet") : []) {
        const rect = sheet.getBoundingClientRect();

        if (rect.height < height / 2 || rect.width > width * 0.6) {
            continue;
        }

        if (rect.right <= left || rect.left >= right) {
            continue;
        }

        if (rect.left - left >= right - rect.right) {
            right = rect.left;
        } else {
            left = rect.right;
        }
    }

    left = Math.max(left, 0);
    right = Math.min(right, width);

    if (right - left < 300) {
        [left, right] = [0, width];
    }

    // Wide enough on a wide pane that most notices take one line, so more of them fit in a short gap.
    const across = Math.min(right - left - 20, 520);
    const middle = (left + right) / 2;
    const bars = [...document.querySelectorAll(CHROME)]
        .map((element) => [element, element.getBoundingClientRect()])
        .filter(
            ([element, rect]) =>
                rect.height > 0 &&
                rect.top < height / 2 &&
                rect.right > middle - across / 2 &&
                rect.left < middle + across / 2 &&
                reachable(stack, element, rect),
        )
        .map(([, rect]) => rect)
        .sort((a, b) => a.top - b.top);
    let top = 0;
    let room = null;
    // A gap takes the notices when the first of them fits in it, a long one too.
    const first = stack.querySelector(".notice:not([hidden], .leaving)");
    const needed = Math.max(ROOM_MIN, (first?.offsetHeight ?? 0) + GAP);

    for (const rect of bars) {
        if (rect.top - top >= needed) {
            room = rect.top - GAP - top;
            break;
        }

        top = Math.max(top, rect.bottom + GAP);
    }

    room = Math.round(Math.min(room ?? Infinity, height * 0.4, height - top - GAP));
    stack.style.setProperty("--notice-top", `${Math.round(top)}px`);
    stack.style.setProperty("--notice-left", `${Math.round(middle)}px`);
    stack.style.setProperty("--notice-width", `${Math.round(across)}px`);
    stack.style.setProperty("--notice-room", `${Math.max(room, ROOM_MIN - GAP)}px`);

    return room;
}

/**
 * Which notices to show first: the newest, then those that offer something (Undo) from the newest, as their time to
 * act runs out, then each error from the oldest, then the others from the newest. A new notice shows, so the live
 * region reads it out, except where only one shows and an Undo waits. An error that waits behind "+N more" holds its
 * countdown until it shows.
 */
export function noticeOrder(notices, one = false) {
    const newest = notices.at(-1);
    const rest = notices.filter((notice) => notice !== newest);
    const acts = rest.filter((notice) => notice.action).reverse();
    const errors = rest.filter((notice) => !notice.action && notice.level === "error");
    const others = rest.filter((notice) => !notice.action && notice.level !== "error").reverse();

    // Where only `one` shows (above a modal sheet), the newest that offers something shows before a newer notice.
    if (one && newest && !newest.action && acts.length > 0) {
        return [acts[0], newest, ...acts.slice(1), ...errors, ...others];
    }

    return newest ? [newest, ...acts, ...errors, ...others] : [];
}

/** How many of `order` fit in `room` pixels, from their measured heights: one at least, `most` at most. */
export function noticesThatFit(order, heights, room, most = NOTICES_SHOWN) {
    let used = 0;
    let fit = 0;

    for (const notice of order.slice(0, most)) {
        const next = used + (fit > 0 ? GAP : 0) + (heights.get(notice.id) ?? 46);
        const more = fit + 1 < order.length ? MORE_H : 0;

        if (fit > 0 && next + more > room) {
            break;
        }

        used = next;
        fit++;
    }

    return Math.max(1, fit);
}
