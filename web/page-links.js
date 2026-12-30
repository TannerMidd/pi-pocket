// Addressed pages use the session's existing route and history owner, never an extra Back layer.
import { onRoute, popRoute, pushRoute, routeUnder, shownRoute } from "./back.js";
import { pageAt, pageHref } from "./page-address.js";
import { safeMode } from "./safe-mode.js";
import { store, viewSynced } from "./store.js";

const base = ({ conversationId }) => (conversationId === null ? "/" : `/s/${conversationId}`);
const kept = ({ over, fromIndex }) => ({ ...(over && { over }), ...(fromIndex && { fromIndex }) });

/** The server's UI list is already filtered for this person. A cached transcript is not authorization. */
function status(record, target, state) {
    const { me, server, missing, family, conversationId } = state;

    if (
        safeMode() ||
        me === null ||
        missing ||
        family ||
        !target.href.startsWith(`${base(state)}#`)
    ) {
        return "absent";
    }

    if (!me || !server) {
        return "waiting";
    }

    const listed = server.ui?.find((entry) => entry.module === target.module);

    if (!listed) {
        return "absent";
    }

    const synced = conversationId === null || viewSynced(conversationId);

    if (!record || record.url !== listed.url || record.status === "loading") {
        return synced ? "changing" : "waiting";
    }

    if (record.status === "failed") {
        return synced ? "failed" : "absent";
    }

    if (record.adds.page.get(target.id)?.address !== true) {
        return "absent";
    }

    return synced ? "ready" : "waiting";
}

/**
 * Whether a page that is already open stays. Its frame waits for a new version, and shows why one failed, as other pages
 * do: the unsaved work in it is still there for the next version or Undo. A page that is not open yet needs "ready".
 */
const stays = (now) => now === "ready" || now === "changing" || now === "failed";

/** The same page on the same session: another view of it, not another opening. */
const sameOpening = (page, target) =>
    page?.href &&
    page.module === target.module &&
    page.id === target.id &&
    page.href.split("#")[0] === target.href.split("#")[0];

export function pageLinks(modules) {
    const href = (module, id, piece) => pageHref(shownRoute().split("#")[0], module, id, piece);
    let pending = null;
    let timer;

    function cancel() {
        clearTimeout(timer);
        pending = null;
    }

    // Also called when the app closes a page indirectly, for example to open the Running board.
    function leave(replace) {
        cancel();
        const path = base(store.state);

        if (!replace && routeUnder() === path) {
            popRoute(path);
        } else {
            pushRoute(path, { replace: true, state: kept(store.state) });
        }
    }

    function enter(target) {
        cancel();
        const { page } = store.state;

        store.set({
            page: { ...target, opening: sameOpening(page, target) ? page.opening : {} },
            sheet: null,
            launcher: false,
            board: false,
            boardAgents: null,
            drawer: false,
        });
    }

    function open(module, id, piece = "", replace = false) {
        if (store.state.family) {
            return;
        }

        const target = { module, id, piece, href: href(module, id, piece) };

        if (status(modules.get(module), target, store.state) === "ready") {
            pushRoute(target.href, { replace, state: kept(store.state) });
            enter(target);
        }
    }

    function resolve() {
        const { page } = store.state;
        const target = pending ?? page;

        if (!target?.href || target.href !== shownRoute()) {
            cancel();

            return;
        }

        const now = status(modules.get(target.module), target, store.state);

        if (!pending && stays(now)) {
            return;
        }

        if (
            now === "absent" ||
            now === "failed" ||
            (pending && (store.state.board || (page && !page.href)))
        ) {
            leave(true);
        } else if (now === "ready") {
            enter(target);

            return;
        } else if (!pending) {
            wait(target);
        }

        if (page?.href) {
            store.set({ page: null });
        }
    }

    function wait(target) {
        cancel();
        pending = target;
        timer = setTimeout(() => {
            if (pending && pending.href === shownRoute()) {
                leave(true);
            } else {
                cancel();
            }
        }, 5000);
    }

    function arrive() {
        const target = pageAt(location);
        const page = store.state.page;

        if (target && target.href !== page?.href && target.href !== pending?.href) {
            wait(target);
            resolve();
        } else if (!target) {
            cancel();

            if (page?.href) {
                store.set({ page: null });
            }
        }
    }

    onRoute(arrive);
    queueMicrotask(arrive);

    let previous = null;

    store.subscribe(({ page }) => {
        const old = previous;

        previous = page;

        if (!page?.href && !pending && old?.href === shownRoute()) {
            leave(false);
        } else if (pending || page?.href) {
            queueMicrotask(resolve);
        }
    });

    // Only a plain click on a link at the current base. Leave downloads, other tabs and navigation
    // to another session to the browser. A cold link must pass the same checks on arrival.
    document.addEventListener("click", (event) => {
        if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.ctrlKey ||
            event.altKey ||
            event.metaKey ||
            event.shiftKey
        ) {
            return;
        }

        const link = event.target.closest?.("a[href]");

        if (
            !link ||
            link.hasAttribute("download") ||
            (link.target && link.target !== "_self") ||
            link.origin !== location.origin ||
            link.search ||
            link.pathname !== base(store.state)
        ) {
            return;
        }

        const target = pageAt(link);

        if (target) {
            event.preventDefault();
            open(target.module, target.id, target.piece);
        }
    });

    return {
        href,
        open,
        available: (record, target) => stays(status(record, target, store.state)),
    };
}
