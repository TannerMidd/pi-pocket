// The back stack: what back (a phone's swipe or back button, the browser's) closes, newest first.
//
// Each layer over the conversation (a sheet, the drawer, the launcher, the Files tile or Browser panel where they
// cover the screen, a file opened in the Files tile) is a history entry of its own, so back closes what opened last
// instead of leaving the session. Routes (`/s/12`) are history entries too, written here so that routes and the layers
// above them stay in order. This module knows nothing of the app's state: store.js asks for routes and hears when back
// changes one, and components register their layers with `useBack` (or `addLayer` and `removeLayer`).
//
// Each entry this module writes says how many layers it stands for (`history.state.pocket.layers`), how many steps
// back the session list's entry is (`back`), when known, and the route whose entry is under its route's (`from`), when
// known. A home screen app keeps an entry of the list's under the list itself: the system's swipe back there has no
// browser page to land on, and would otherwise leave the app blank.
// The app is the truth and history follows it: a layer closed by a tap takes its entry back off; one opened adds an
// entry. Going back (the person's own) closes the layers above the entry it lands on.

import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { LIST_OVER, TOUCH_WIDE } from "./wide.js";
import { pageAt } from "./page-address.js";
import { inPane, paneHistory } from "./pane-context.js";

const history = inPane ? paneHistory(window.history) : globalThis.history;

/** The open layers, oldest first: `{ close, gone, shown }`. */
const layers = [];
/** How many layers the current history entry stands for. Entries from before this app wrote any count none. */
const depth = () => history.state?.pocket?.layers ?? 0;
/** An iPhone or iPad home screen app: no browser around it, so a back it takes must find something of the app's. */
const homeScreen = () => navigator.standalone === true;
/** How long to wait for layers that open and close together (one sheet swapped for another) before writing history. */
const SETTLE_MS = 40;
/** How long a traversal this module asked for may take to arrive; one that cannot happen never does. */
const TRAVERSE_MS = 500;

const routeListeners = [];
const routeListener = () => routeListeners.forEach((run) => run());
const routeHere = () => pageAt(location)?.href ?? location.pathname;

/** A traversal restores the session first, then any page on that session. */
export function onRoute(listener) {
    routeListeners.push(listener);
}

// ─── History, one step at a time ──────────────────────────────────────────────────

/** History's changes, in order: a traversal finishes before the next push, which would otherwise be undone by it. */
let chain = Promise.resolve();

function queue(step) {
    chain = chain.then(step).catch((error) => console.error("back stack:", error));

    return chain;
}

/** The traversal this module asked for: `done` when its popstate arrives. */
let expected = null;
/** Route changes the app shows already whose turn in `chain` has not come: each writes its own address. */
let routesWaiting = 0;

// A browser navigation (an address typed, a bookmark) leaves the old document usable until the new
// one arrives. A layer closed meanwhile must not take its entry back off: that history.go cancels
// the navigation, and the person stays where they were. Watch only while layers have entries: a
// beforeunload listener can cost a page its back/forward cache in some browsers.
let departure = null;

function leaving(event) {
    departure = event;
}

function resumeLayers() {
    if (departure) {
        departure = null;
        settle();
    }
}

addEventListener("pageshow", resumeLayers);
window.navigation?.addEventListener("navigateerror", resumeLayers);

/**
 * How long a traversal that came late is still taken for this module's, not the person's. A browser can hold a
 * traversal back while the page is busy (after a reload, say); asked again, it would go back twice (F bug 7).
 */
const LATE_MS = 5000;
/** A traversal that did not arrive in `TRAVERSE_MS`: where it lands (`layers`), its `follow`, and until when. */
let late = null;

/**
 * Go `delta` entries through history and wait until there. With `follow`, the traversal should stay on the route the
 * app shows, and should it land on another one, the app follows the address, unless a newer route waits its turn.
 * Resolves true when it arrived, and false when it did not arrive in time: then it is never asked again, and its
 * popstate, should it come, is still this module's (`late`).
 */
function traverse(delta, { follow = false } = {}) {
    const landing = depth() + delta;

    return new Promise((resolve) => {
        const done = (arrived) => {
            clearTimeout(timer);
            expected = null;
            resolve(arrived);
        };

        const timer = setTimeout(() => {
            late = { layers: landing, follow, until: performance.now() + LATE_MS };
            done(false);
        }, TRAVERSE_MS);

        late = null;
        expected = { done: () => done(true), follow };
        history.go(delta);
    });
}

/**
 * Make history match the open layers: add an entry for each new one, or go back past those closed by a tap. New
 * entries wait for the page's first tap or key: Chrome's back button skips entries added before anyone touched it.
 */
async function reconcile() {
    // A layer registered by a render that never showed (it threw, and a boundary caught it) was never open.
    for (const layer of layers.filter((each) => !each.shown)) {
        removeLayer(layer);
    }

    // Bounded: an entry that cannot be reached (history cut short) leaves history as it is rather than looping.
    for (let tries = 0; tries < 4; tries++) {
        const at = depth();

        if (at > layers.length) {
            // A listener that asks the person to confirm can keep the page: then history follows as usual.
            if (departure && !departure.defaultPrevented && !departure.returnValue) {
                return;
            }

            // One that did not arrive is not asked again: its popstate settles history when it comes.
            if (!(await traverse(layers.length - at, { follow: true }))) {
                return;
            }
        } else {
            if (at < layers.length && !touched()) {
                if (!waitingForTap) {
                    waitingForTap = true;
                    afterFirstTap(() => {
                        waitingForTap = false;
                        settle();
                    });
                }

                return;
            }

            if (!inPane && layers.length) {
                addEventListener("beforeunload", leaving);
            }

            for (let count = at + 1; count <= layers.length; count++) {
                history.pushState(entry(count), "", location.href);
            }

            guardRoot();

            return;
        }
    }
}

let waitingForTap = false;

/** Someone has tapped or typed on this page (where the browser says; elsewhere, assume so). */
const touched = () => navigator.userActivation?.hasBeenActive ?? true;

/**
 * Run `then` at the page's first tap or key, before what the tap itself does. A finger's lift counts: a long press (a
 * session row's) makes no click.
 */
function afterFirstTap(then) {
    const once = () => {
        removeEventListener("click", once, true);
        removeEventListener("pointerup", once, true);
        removeEventListener("keydown", once, true);
        then();
    };

    addEventListener("click", once, true);
    addEventListener("pointerup", once, true);
    addEventListener("keydown", once, true);
}

/** A layer's entry: its route's, standing for `count` layers. The list goes under the route itself only. */
function entry(count) {
    const { listUnder, ...route } = history.state?.pocket ?? {};

    return { pocket: { ...route, layers: count } };
}

let timer = 0;

function settle() {
    clearTimeout(timer);
    timer = setTimeout(() => queue(reconcile), SETTLE_MS);
}

addEventListener("popstate", (event) => {
    departure = null;

    if (!depth()) {
        removeEventListener("beforeunload", leaving);
    }

    // A traversal of this module's that came late: where it was to land, and soon enough. Anything else is the person's.
    const lateOne =
        !expected &&
        late !== null &&
        performance.now() < late.until &&
        (event.state?.pocket?.layers ?? 0) === late.layers;

    if (expected || lateOne) {
        const { follow } = expected ?? late;

        if (expected) {
            expected.done();
        }

        late = null;

        if (follow && routesWaiting === 0 && routeHere() !== shown) {
            shown = routeHere();
            routeListener();
        }

        // History may still stand for more layers than are open: settle it, now that it moves again.
        if (lateOne) {
            settle();
        }

        return;
    }

    late = null;

    // The browser showed back as it does (Safari's swipe slides the page before): what closes goes at once, not again.
    if (event.hasUAVisualTransition) {
        document.documentElement.dataset.backShown = "on";
        setTimeout(() => delete document.documentElement.dataset.backShown, 500);
    }

    // The person went back or forward: the layers above the entry it landed on close first, on the route they were
    // opened over, then the route changes (a panel it shows again stays open). Forward goes further from the session
    // list; anything else counts as back.
    const here = routeHere();
    let back = event.state?.pocket?.back;

    // A fragment typed into the address bar on this document can bypass the plain-link handler.
    if (!event.state?.pocket && here.includes("#x/") && here !== shown) {
        back = typeof shownBack === "number" ? shownBack + depth() + 1 : undefined;
        history.replaceState({ pocket: { layers: 0, back, from: shown } }, "", location.href);
    }

    if (here !== shown) {
        shown = here;
        heading(
            event.hasUAVisualTransition
                ? "shown"
                : typeof back === "number" && typeof shownBack === "number" && back > shownBack
                  ? "forward"
                  : "back",
        );
    }

    shownBack = back;

    const at = event.state?.pocket?.layers ?? 0;

    while (layers.length > at) {
        const layer = layers.pop();

        layer.gone = true;
        layer.close();
    }

    routeListener();

    // Forward onto layers that are gone: back down to the ones open.
    if (at > layers.length) {
        settle();
    }

    // A home screen app has no browser page behind it: the swipe must find the app's own list, not a blank page.
    if (homeScreen()) {
        guardRoot();
    }
});

// ─── Taps that land on what just moved ─────────────────────────────────────────────

/**
 * When something last came or went at a tap: a layer opened or closed, or a route opened, right after a finger (or a
 * mouse button) let go. A second tap that follows quickly (a double tap, an impatient one) would land on whatever slid
 * in under the finger (a tile of the sheet that just rose, a row of the screen that just pushed in, the scrim that
 * closes it) rather than on anything the person saw, so it is let go, focus and all. Only a finger's or a mouse's:
 * keys and scripts are not held back. What moves on its own (a reply that opens a session, a sheet the server closes,
 * Escape) is not at a tap, and holds nothing back. Nor is a press on another session's row, while the tapped row is
 * still where it was: nothing moved under the finger there, so it is a new choice.
 */
let movedAt = -Infinity;
let liftedAt = -Infinity;
let liftedRail = null;
let movedRail = null;
let liftedRow = null;
let movedRow = null;
const SETTLING_MS = 280;
const AT_TAP_MS = 400;

const moved = () => {
    if (performance.now() - liftedAt < AT_TAP_MS) {
        movedAt = performance.now();
        movedRail = liftedRail;
        movedRow = liftedRow;
    }
};

const railTarget = (event) => event.target.closest?.(".desktop-rail :is([data-nav], [data-pin])");
const rowTarget = (event) => event.target.closest?.(".session-row");

/** A press on a row other than the tapped one, which has not moved since (`x`, `y`: where it was). */
const otherRow = (event, { row, x, y }) => {
    const pressed = rowTarget(event);

    if (!pressed || pressed === row || !row.isConnected) {
        return false;
    }

    const now = row.getBoundingClientRect();

    return Math.hypot(now.x - x, now.y - y) < 4;
};

addEventListener(
    "pointerup",
    (event) => {
        liftedAt = performance.now();
        liftedRail = railTarget(event) ? { y: event.clientY } : null;

        const row = rowTarget(event);
        const at = row?.getBoundingClientRect();

        liftedRow = row ? { row, x: at.x, y: at.y } : null;
    },
    { capture: true, passive: true },
);

/** A finger's or a mouse's press or click, just after something moved under it. */
const tooSoon = (event) => {
    if (!event.isTrusted || event.detail === 0 || performance.now() - movedAt >= SETTLING_MS) {
        return false;
    }

    if (movedRow && otherRow(event, movedRow)) {
        return false;
    }

    // The desktop rail stays put. A press a button away is a deliberate change of destination.
    return !(movedRail && Math.abs(event.clientY - movedRail.y) >= 40 && railTarget(event));
};

// Held back from the press too: a field that slid in under the finger does not take the focus (and the keyboard).
addEventListener(
    "mousedown",
    (event) => {
        if (tooSoon(event)) {
            event.preventDefault();
            event.stopPropagation();
        }
    },
    true,
);
addEventListener(
    "click",
    (event) => {
        if (tooSoon(event)) {
            event.preventDefault();
            event.stopPropagation();
        }
    },
    true,
);

// ─── Layers ───────────────────────────────────────────────────────────────────────

/**
 * A layer opened: back closes it with `close` until `removeLayer` says it closed some other way. `shown` false waits for
 * the caller to say it showed (`useBack`, once its render is on screen).
 */
export function addLayer(close, { shown = true } = {}) {
    const layer = { close, gone: false, shown };

    // Stopping a browser load need not fire navigateerror. A new opening uses the stack again.
    departure = null;
    layers.push(layer);
    moved();
    settle();

    return layer;
}

/** A layer closed by a tap, a key, or its owner: its history entry goes too. */
export function removeLayer(layer) {
    const at = layers.indexOf(layer);

    layer.gone = true;

    if (at !== -1) {
        layers.splice(at, 1);
        moved();
        settle();
    }
}

/**
 * A layer for as long as `open` is true: back calls `close`, which must make `open` false. Registered while rendering,
 * so a panel and a layer inside it that show together (after a reload) stack in that order, the inner one on top.
 */
export function useBack(open, close) {
    const layer = useRef(null);

    if (layer.current) {
        layer.current.close = close;
    }

    if (open && (layer.current === null || layer.current.gone)) {
        layer.current = addLayer(close, { shown: false });
    }

    useLayoutEffect(() => {
        if (layer.current) {
            layer.current.shown = true;
        }
    });
    useEffect(() => {
        if (!open && layer.current) {
            removeLayer(layer.current);
            layer.current = null;
        }
    });
    useEffect(
        () => () => {
            if (layer.current) {
                removeLayer(layer.current);
            }
        },
        [],
    );
}

/** Back has somewhere to go in the app: a layer to close, or a route opened from the session list's. */
export const canGoBack = () =>
    layers.length > 0 || depth() > 0 || (history.state?.pocket?.back ?? 0) > 0;

/** Back, as the system's back does it: for gestures of the app's own. */
export const goBack = () => history.back();

/** What `pushRoute` kept on the route's entry under `key`, or undefined. */
export const routeState = (key) => history.state?.pocket?.[key];

/** Values for the entry a fresh page starts on, kept until `startHistory` writes that entry. */
let firstEntry = {};
let started = false;
/** The keys `markRoute` has kept: an entry that history moves or writes again keeps them. */
const marked = new Set();

/**
 * Keep `value` under `key` on the route's entry as it stands (a visit's key, for an entry that came without one). An
 * entry this module has not written yet (a fresh page, or a reload) gets it when `startHistory` writes it.
 */
export function markRoute(key, value) {
    const pocket = history.state?.pocket;

    marked.add(key);

    if (!started) {
        firstEntry = { ...firstEntry, [key]: value };
    }

    if (pocket) {
        history.replaceState(
            { ...history.state, pocket: { ...pocket, [key]: value } },
            "",
            location.href,
        );
    }
}

/** What `markRoute` kept on the route's entry, to write again on the entry that takes its place. */
function carried() {
    const pocket = history.state?.pocket ?? {};
    const kept = { ...firstEntry };

    for (const key of marked) {
        if (pocket[key] !== undefined) {
            kept[key] = pocket[key];
        }
    }

    return kept;
}

/**
 * The route this one was opened over (a path), whose entry is under this route's, so `popRoute` goes back there.
 * Undefined when not known, or while history has not caught up with the route the app shows.
 */
export const routeUnder = () => (routeHere() === shown ? history.state?.pocket?.from : undefined);

// ─── Routes ───────────────────────────────────────────────────────────────────────

/** The session list's route. */
const HOME = "/";

/** The route the app shows, ahead of history while layers come off for a new one; how far back the list is from it. */
let shown = routeHere();

export const shownRoute = () => shown;
let shownBack = history.state?.pocket?.back;
let routeTimer = 0;
let homeRequest = 0;

/**
 * One entry of the list's under it, where the app is a home screen app's root: the system's swipe back then lands on
 * the app, not on the blank page outside it. An entry already guarded adds none.
 */
function guardRoot() {
    if (
        !homeScreen() ||
        routeHere() !== HOME ||
        layers.length > 0 ||
        history.state?.pocket?.guard
    ) {
        return;
    }

    history.pushState({ pocket: { layers: 0, back: 0, guard: true } }, "", location.href);
    shownBack = 0;
}

/** The window a route slides into (the conversation's, or the list's on phones), whose mark says which way. */
let routeWindow = null;

/** The route slide ended: its mark goes. A slide that never played (a wide screen, reduced motion) ends on a timer. */
function landed() {
    clearTimeout(routeTimer);
    routeWindow?.removeEventListener("animationend", slid);
    delete routeWindow?.dataset.route;
    routeWindow = null;
}

const slid = (event) => /^route-(forward|back)$/.test(event.animationName) && landed();

/**
 * Which way the last route change went, for the screen it brings to slide in from that side (style.css): `forward` to
 * a session, `back` to the one before or up to the list. Only while it slides. On the window, not the page's root: a
 * mark there would restyle the whole page twice for each route.
 */
function heading(way) {
    landed();
    routeWindow = document.querySelector(".pane");

    // Beside the list that was tapped, the conversation only changes.
    if (routeWindow === null || (TOUCH_WIDE.matches && !LIST_OVER.matches)) {
        routeWindow = null;

        return;
    }

    routeWindow.dataset.route = way;
    routeWindow.addEventListener("animationend", slid);
    routeTimer = setTimeout(landed, 600);
}

/**
 * A route's slide plays now: what it brings in needs no entrance of its own (`transcript.js`). Only narrower than the
 * sidebar shows (style.css).
 */
export const routeSliding = () => routeWindow !== null && matchMedia("(max-width: 959px)").matches;

/**
 * Show a route: its own entry, after the layers above this one, so back from it comes back here. With `replace`, it
 * takes this route's place instead. `state` is kept on the entry (and its layers' entries) for the route's owner to read
 * with `routeState`. The history entry follows the app a moment later while open layers come off.
 */
export function pushRoute(path, { replace = false, state: kept = {} } = {}) {
    // There already, or on the way (history lags while layers come off): nothing more to write.
    if (path === shown && !replace) {
        return;
    }

    // The route it opens over: history follows in order, so that route's entry is the one under the new entry.
    const under = shown;

    homeRequest++;
    heading(path === HOME ? "back" : "forward");
    moved();
    shown = path;
    routesWaiting++;
    queue(async () => {
        routesWaiting--;

        if (depth() > 0) {
            await traverse(-depth());
        }

        const here = history.state?.pocket;
        const back =
            path === HOME
                ? 0
                : replace
                  ? here?.back
                  : typeof here?.back === "number"
                    ? here.back + 1
                    : undefined;
        // In this route's place, it is over what this route was over.
        const from = replace ? here?.from : under;
        const state = {
            pocket: { ...kept, layers: 0, back, ...(from === undefined ? {} : { from }) },
        };

        shownBack = back;

        if (replace) {
            history.replaceState(state, "", path);
        } else {
            history.pushState(state, "", path);
        }
    });
    // Layers still open (a panel that stays) get their entries again, above the new route.
    settle();
}

/**
 * Back to the route under this one (the one a route was opened over), which the app shows already: as `pushRoute` goes
 * to a new route, but back, so that no entry of the route left stays to come back to. The layers still open (a sheet
 * that stays) get their entries again over it. Should history not land there, the app follows the address.
 */
export function popRoute(path) {
    homeRequest++;
    heading("back");
    moved();
    shown = path;
    routesWaiting++;
    queue(async () => {
        routesWaiting--;
        await traverse(-(depth() + 1), { follow: true });
        shownBack = history.state?.pocket?.back;
    });
    settle();
}

/**
 * Go up to the session list: back to its entry when it is known, past the sessions opened from it, so back from the
 * list leaves the app as it would from any first page. Otherwise `fallback`, which shows the list some other way.
 */
export function goHome(fallback) {
    const request = ++homeRequest;

    return queue(() => {
        if (request !== homeRequest) {
            return;
        }

        const state = history.state;
        const path = shown;
        const back = state?.pocket?.back;
        const steps = typeof back === "number" && back > 0 ? back + depth() : 0;

        // Old entries can be dropped. The length also counts forward entries, so even a jump within it may fail.
        if (steps <= 0 || steps > history.length - 1) {
            fallback();

            return;
        }

        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                removeEventListener("popstate", done);
                resolve();
            };

            const timer = setTimeout(() => {
                done();

                // A newer request or route must not be undone by recovery from this one.
                if (request === homeRequest && shown === path && history.state === state) {
                    fallback();
                }
            }, TRAVERSE_MS);

            // Keep normal popstate handling: Home closes layers as well as changing the route.
            addEventListener("popstate", done);
            history.go(-steps);
        });
    });
}

/**
 * Start: on a fresh page (not a reload, which keeps its entries), mark the entry, and when it opens a conversation
 * straight away (a link, a notification, a home screen icon that remembers) and `home` asks for it, put the session
 * list under it, so back goes there rather than out of the app.
 */
export function startHistory({ home }) {
    const pocket = history.state?.pocket;

    started = true;

    if (pocket && !pocket.listUnder) {
        // Chromium can keep a push made as a reload commits, but not the entries under it. Rebuild the layers
        // from what opens, rather than backing out of the app or leaving Back with nowhere to go.
        const nav = window.navigation;

        if (
            pocket.layers > 0 &&
            nav?.currentEntry &&
            !nav.entries()[nav.currentEntry.index - pocket.layers]?.sameDocument
        ) {
            history.replaceState({ ...history.state, pocket: { ...pocket, layers: 0 } }, "");
        }

        settle();

        return;
    }

    if (routeHere() === HOME) {
        history.replaceState({ pocket: { layers: 0, back: 0 } }, "", location.href);
        guardRoot();
    } else if (home) {
        if (homeScreen()) {
            listUnderNow();
        } else {
            listUnderOnFirstTap();
        }
    } else {
        history.replaceState({ pocket: { layers: 0, ...carried() } }, "", location.href);
    }

    shownBack = history.state.pocket.back;
    settle();
}

/**
 * Put the list's entry under a conversation opened in a home screen app at once, not at the first tap: a system swipe
 * back there must find the list before anyone has touched the page. The list's own entry under it keeps the next one
 * from leaving too (`guardRoot`).
 */
function listUnderNow() {
    const here = location.pathname + location.search + location.hash;
    const kept = carried();

    history.replaceState({ pocket: { layers: 0, back: 0 } }, "", HOME);
    history.pushState({ pocket: { layers: 0, back: 0, guard: true } }, "", HOME);
    history.pushState({ pocket: { layers: 0, back: 1, ...kept } }, "", here);
}

/**
 * Put the session list's entry under this conversation's at the first tap or key, not before: Chrome's back button
 * skips entries a page adds before anyone has touched it. Marked meanwhile, so a reload before then still does it.
 */
function listUnderOnFirstTap() {
    history.replaceState(
        { pocket: { layers: 0, listUnder: true, ...carried() } },
        "",
        location.href,
    );

    const put = () => {
        // A layer open above it (a notification opened the chat): at a tap once it has closed.
        if (depth() > 0) {
            return;
        }

        removeEventListener("click", put, true);
        removeEventListener("keydown", put, true);

        // Gone to another route already: history stays as it is.
        if (!history.state?.pocket?.listUnder) {
            return;
        }

        const here = location.pathname + location.search + location.hash;
        const kept = carried();

        history.replaceState({ pocket: { layers: 0, back: 0 } }, "", HOME);
        history.pushState({ pocket: { layers: 0, back: 1, ...kept } }, "", here);
        shownBack = 1;
    };

    addEventListener("click", put, true);
    addEventListener("keydown", put, true);
}

/** Change the address without a new entry (dropping a query the app has read), keeping what this module wrote. */
export function replaceAddress(path) {
    const here = routeHere();

    history.replaceState(history.state, "", path);

    if (shown === here) {
        shown = routeHere();
    }
}
