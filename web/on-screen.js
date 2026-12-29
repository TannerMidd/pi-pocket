// Which sessions and subagents this tab has on its screen, so that the server sends what they do now (`POST /api/peeks`):
// once scrolling settles, and only those. A view marks an element with `data-peek`, the id of what it shows; the frame
// around it, which is the app's, finds the marks (`useOnScreen`). The server checks who may see each.
import { useEffect, useRef } from "preact/hooks";
import { onPageVisibility, pageVisible } from "./host.js";
import { api, store } from "./store.js";

/** How long the tiles on screen must stay put before the server hears of them: scrolling past is not looking. */
const SETTLE_MS = 250;
/** As many as the server keeps live for a tab (`MAX_PEEKS`): the tiles and the subagent rows in them. */
const MAX_LIVE = 20;
/** Waits before sending the list again after a send failed, growing with each failure. */
const RETRY_MS = [1000, 3000, 10_000];

const hidden = () => !pageVisible();

/** Each tile element the observers watch, and whether it is on screen. */
const onScreen = new Map();
let settleTimer = 0;
/** The connection and list last sent, so the same list is not sent twice. */
let sentKey = null;
let lastStream;
/** Numbers each list, so the server drops one that arrives after a newer one. */
let seq = 0;
let failures = 0;

function screenIds() {
    // A hidden tab looks at nothing: its tiles stop until it shows again.
    if (hidden()) {
        return [];
    }

    // The tiles first, so a tile's subagents cannot take the room a lower tile needs; the rows after them.
    const tiles = [];
    const agents = [];

    for (const [element, visible] of onScreen) {
        if (!element.isConnected) {
            onScreen.delete(element);
        } else if (visible) {
            (element.dataset.peekKind === "agent" ? agents : tiles).push(
                Number(element.dataset.peek),
            );
        }
    }

    return [...new Set([...tiles, ...agents])].slice(0, MAX_LIVE);
}

function settle(delay = SETTLE_MS) {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(sendScreen, delay);
}

function sendScreen() {
    const { server, streamId } = store.state;

    if (server?.peeks !== true || !streamId) {
        return;
    }

    const ids = screenIds();
    const key = `${streamId}:${ids.join(",")}`;

    if (key === sentKey) {
        return;
    }

    // A connection starts without a list: no tiles yet (or turned off) needs nothing sent.
    if (ids.length === 0 && !sentKey?.startsWith(`${streamId}:`)) {
        sentKey = key;

        return;
    }

    sentKey = key;
    api("peeks", { connection: streamId, seq: ++seq, ids }).then(
        () => {
            failures = 0;
        },
        () => {
            // Try again soon: a moment without the network must not leave the tiles stale.
            sentKey = null;
            settle(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]);
        },
    );
}

// Each connection to the server starts without tiles (a reconnect or a restart; a session switch keeps the connection):
// say again which are on screen.
store.subscribe((state) => {
    if (state.streamId !== lastStream) {
        lastStream = state.streamId;
        settle(0);
    }
});

onPageVisibility(() => {
    settle(hidden() ? 0 : SETTLE_MS);
});

const idOf = (element) => Number(element.dataset.peek);

/** Watch the marks in a frame of the app's for being on screen, wherever and whenever a view draws them. */
export function useOnScreen(frame) {
    const watched = useRef(new Set());

    useEffect(() => {
        const box = frame.current;
        const seen = watched.current;

        const watcher = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                if (seen.has(entry.target)) {
                    onScreen.set(entry.target, entry.isIntersecting);
                }
            }

            settle();
        });

        const forget = (element) => {
            watcher.unobserve(element);
            seen.delete(element);
            onScreen.delete(element);
        };

        // New marks join the watch; those that went leave it. A mark that names another one is settled again.
        const look = () => {
            const now = new Set(
                [...box.querySelectorAll("[data-peek]")].filter((element) => idOf(element) > 0),
            );

            for (const element of seen) {
                if (!now.has(element)) {
                    forget(element);
                }
            }

            for (const element of now) {
                if (!seen.has(element)) {
                    seen.add(element);
                    watcher.observe(element);
                }
            }

            settle();
        };

        const changes = new MutationObserver((records) => {
            const marks = (nodes) =>
                [...nodes].some(
                    (node) =>
                        node instanceof Element &&
                        (node.matches("[data-peek]") || node.querySelector("[data-peek]") !== null),
                );

            // A line of an answer that streams in a tile changes no mark.
            if (
                records.some(
                    ({ type, addedNodes, removedNodes }) =>
                        type === "attributes" || marks(addedNodes) || marks(removedNodes),
                )
            ) {
                look();
            }
        });

        changes.observe(box, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["data-peek"],
        });
        look();

        return () => {
            changes.disconnect();
            [...seen].forEach(forget);
            watcher.disconnect();
            settle();
        };
    }, []);
}
