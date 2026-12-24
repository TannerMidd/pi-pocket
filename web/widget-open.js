// "Open this widget": the one way the library, the launcher, the sidebar, @, and links open a saved widget, and the one
// list of them. The layer that holds widgets on screen takes it from here: only `openThisWidget` calls it.
import { api, navigate, store } from "./store.js";
import { personStorage } from "./person-storage.js";
import { parseWidgetVersion, validWidget } from "./panel-layout.js";
import { keepPictures } from "./widget-picture.js";
import { openWidget } from "./widget-target.js";

const FAVORITES = "widgets.favorites";
const RECENT = "widgets.recent";
/** How old the list may be before a place that shows it asks again. */
const RECHECK_MS = 5_000;

export function openThisWidget(id, version = null) {
    if (validWidget(id, version)) {
        keep(RECENT, [id, ...kept(RECENT).filter((each) => each !== id)].slice(0, 50));
    }

    openWidget(id, version);
}

function kept(key) {
    try {
        const list = JSON.parse(personStorage.get(key) ?? "[]");

        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

const keep = (key, list) => personStorage.set(key, list.length === 0 ? null : JSON.stringify(list));

/** The person's favorites, oldest first, with their names, so the sidebar draws them without asking the server. */
export const favorites = () => kept(FAVORITES);

export const isFavorite = (id) => favorites().some((each) => each.id === id);

export function toggleFavorite({ id, name }) {
    const list = favorites();

    keep(
        FAVORITES,
        isFavorite(id) ? list.filter((each) => each.id !== id) : [...list, { id, name }],
    );
    store.set({ widgetFavorites: (store.state.widgetFavorites ?? 0) + 1 });
}

/** A deleted widget leaves the list and the favorites at once. */
export function forgetWidget(id) {
    const index = store.state.widgetIndex;
    const star = favorites().find((each) => each.id === id);

    if (star) {
        toggleFavorite(star);
    }

    if (index) {
        store.set({
            widgetIndex: { ...index, items: index.items.filter((item) => item.id !== id) },
        });
    }
}

let asked = { person: null, at: 0, request: null };

/** The widgets this person can open, favorites first, then the last opened, then the last changed. */
export function widgetList() {
    const index = store.state.widgetIndex;

    if (!index || index.person !== store.state.me?.id) {
        return null;
    }

    const stars = new Set(favorites().map((each) => each.id));
    const recent = kept(RECENT);
    const rank = (item) =>
        stars.has(item.id) ? -1 : recent.includes(item.id) ? recent.indexOf(item.id) : 1000;

    return [...index.items].sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
}

/** Ask for the list, only from a place that shows widgets: a person who uses none asks nothing. */
export function loadWidgets({ fresh = false } = {}) {
    const person = store.state.me?.id;

    if (!person || (asked.person === person && asked.request)) {
        return asked.request;
    }

    if (!fresh && asked.person === person && Date.now() - asked.at < RECHECK_MS) {
        return null;
    }

    const request = (async () => {
        const params = new URLSearchParams({ kind: "html-widget", limit: 100 });
        const items = [];

        for (let page = 0; page < 5; page++) {
            const answer = await api(`things?${params}`);

            items.push(...answer.items);

            if (!answer.nextCursor) {
                break;
            }

            params.set("cursor", answer.nextCursor);
        }

        // The account can change while the list is on its way.
        if (store.state.me?.id === person) {
            void keepPictures(items.map((item) => item.id));
            store.set({ widgetIndex: { person, items } });
        }
    })().finally(() => {
        asked = { person, at: Date.now(), request: null };
    });

    asked = { person, at: asked.at, request };

    return request;
}

/** How a message names a widget: a link that opens it in the app, with the id that Pi's `widget` tool takes. */
export const widgetMention = ({ id, name }) => `[${name.replace(/[[\]\\]/g, "")}](/?widget=${id})`;

/** A link to a widget of this server, in Pi's reply or a person's message, opens here and not in a new tab. */
document.addEventListener("click", (event) => {
    const link = event.target.closest?.(".md a[href]");

    if (!link || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
    }

    let url;

    try {
        url = new URL(link.getAttribute("href"), location.origin);
    } catch {
        return;
    }

    const id = url.searchParams.get("widget");
    const version = url.searchParams.has("version")
        ? parseWidgetVersion(url.searchParams.get("version"))
        : null;

    if (url.origin !== location.origin || url.pathname !== "/" || !validWidget(id, version)) {
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    const session = Number(url.searchParams.get("session"));

    if (Number.isSafeInteger(session) && session > 0) {
        navigate(session);
    }

    openThisWidget(id, version);
});
