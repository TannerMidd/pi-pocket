// The open widgets of this person on this device: which ones, and where (`widget-places.js`). They do not depend on the
// session on the screen. `widget-layer.js` draws them.
import { replaceAddress } from "./back.js";
import { parseWidgetVersion, validWidget } from "./panel-layout.js";
import { personStorage } from "./person-storage.js";
import { navigate, notify, store } from "./store.js";
import { DOCKS, NO_WIDGETS, readWidgets } from "./widget-places.js";

/** What the device keeps for a person: the open widgets and their places, and each widget's own memory. */
const LAYOUT = "widgets";
const memoryKey = (id) => `widget-memory.${id}`;
const MEMORY_MAX = 65536;

let loadedFor = null;

/** This person's layout on this device. Nothing before the server says who it is. */
export function widgets() {
    const person = store.state.me?.id ?? null;

    if (person === null) {
        return NO_WIDGETS;
    }

    if (loadedFor !== person) {
        loadedFor = person;
        let kept = null;

        try {
            kept = JSON.parse(personStorage.get(LAYOUT));
        } catch {
            // Broken: none.
        }

        store.state.widgets = readWidgets(kept, validWidget);
    }

    return store.state.widgets;
}

function save(layout) {
    personStorage.set(LAYOUT, layout.widgets.length === 0 ? null : JSON.stringify(layout));
    store.set({ widgets: layout });
}

export const widgetOf = (id, layout = widgets()) => layout.widgets.find((each) => each.id === id);

/** The widget in front in `dock`: the one kept, else the last one there that is not folded. */
export function activeIn(dock, layout = widgets()) {
    const here = layout.widgets.filter((each) => each.place === dock && !each.folded);
    const kept = layout.docks[dock]?.active;

    return here.some((each) => each.id === kept) ? kept : (here.at(-1)?.id ?? null);
}

const withDock = (layout, dock, patch) =>
    DOCKS.includes(dock)
        ? { ...layout.docks, [dock]: { ...layout.docks[dock], ...patch } }
        : layout.docks;

/** Change a widget's entry. In a dock it becomes the tab in front. */
export function changeWidget(id, patch) {
    const layout = widgets();
    const old = widgetOf(id, layout);

    if (!old) {
        return;
    }

    const next = { ...old, ...patch };

    if (next.place !== "window") {
        next.back = next.place;
    }

    save({
        ...layout,
        widgets: layout.widgets.map((each) => (each.id === id ? next : each)),
        docks: next.folded ? layout.docks : withDock(layout, next.place, { active: id }),
    });
}

/** Bring a float before the others. Its place in the layout is its depth, not its place in the page. */
export function raiseWidget(id) {
    const layout = widgets();

    if (layout.widgets.at(-1)?.id !== id && widgetOf(id, layout)) {
        save({
            ...layout,
            widgets: [...layout.widgets.filter((each) => each.id !== id), widgetOf(id, layout)],
        });
    }
}

export const placeWidget = (id, place) => changeWidget(id, { place, folded: false });
export const foldWidget = (id, folded) => changeWidget(id, { folded });

export function sizeDock(dock, size) {
    const layout = widgets();

    save({ ...layout, docks: withDock(layout, dock, { size: Math.round(size) }) });
}

/** Open a saved widget, or bring it to the front. It belongs to the person, not to the session on the screen. */
export function openWidget(id, version = null, { place } = {}) {
    if (!validWidget(id, version)) {
        notify("error", "This widget link is invalid.");

        return;
    }

    const layout = widgets();
    const old = widgetOf(id, layout);
    const entry = {
        ...(old ?? { id, back: "right" }),
        version,
        place: place ?? old?.place ?? "right",
        folded: false,
    };

    if (entry.place !== "window") {
        entry.back = entry.place;
    }

    save({
        ...layout,
        widgets: old
            ? layout.widgets.map((each) => (each.id === id ? entry : each))
            : [...layout.widgets, entry],
        docks: withDock(layout, entry.place, { active: id }),
    });
    store.set({ sheet: null, launcher: false, drawer: false });
}

export function closeWidget(id) {
    const layout = widgets();

    personStorage.set(memoryKey(id), null);
    save({ ...layout, widgets: layout.widgets.filter((each) => each.id !== id) });
}

/** What a widget's page keeps on this device: it survives a reload and a move to a different window. */
export function widgetMemory(id) {
    try {
        return JSON.parse(personStorage.get(memoryKey(id)));
    } catch {
        return null;
    }
}

export function keepWidgetMemory(id, json) {
    if (typeof json === "string" && json.length <= MEMORY_MAX && widgetOf(id)) {
        personStorage.set(memoryKey(id), json);
    }
}

export function widgetLink(id, version) {
    const url = new URL("/", location.origin);

    url.searchParams.set("widget", id);

    if (version !== null) {
        url.searchParams.set("version", version);
    }

    return url.href;
}

// Wait past the initial layout restore. A stale session link must not silently target a different session.
export function launchWidget() {
    const params = new URLSearchParams(location.search);
    const id = params.get("widget");

    if (id === null) {
        return;
    }

    const versionText = params.get("version");
    const version = versionText === null ? null : parseWidgetVersion(versionText);
    const session = params.has("session") ? Number(params.get("session")) : null;
    const path = location.href;
    const stop = store.subscribe((state) => {
        if (location.href !== path) {
            stop();
        } else if (state.me && state.connection === "open") {
            stop();
            replaceAddress(location.pathname);

            if (
                !validWidget(id, version) ||
                (session !== null && (!Number.isSafeInteger(session) || session <= 0))
            ) {
                notify("error", "This widget link is invalid.");

                return;
            }

            if (session !== null) {
                navigate(session, { replace: true });
            }

            openWidget(id, version);
        }
    });
}
