// The open widgets of this person on this device: which ones, and where (`widget-places.js`). They do not depend on the
// session on the screen. Only this module opens, moves, and closes one; `widget-layer.js` draws them.
import { replaceAddress } from "./back.js";
import { parseWidgetVersion, validWidget } from "./panel-layout.js";
import { panelWidgets } from "./panel-state.js";
import { personStorage } from "./person-storage.js";
import { navigate, notify, store } from "./store.js";
import { DOCKS, NO_WIDGETS, readWidgets } from "./widget-places.js";
import { keptLayout, syncLayout } from "./widget-sync.js";
import { TOUCH_WIDE_QUERY } from "./wide.js";

/** On a phone, not in a narrow window of a computer, a widget is a pill, or the one open sheet (`state.widgetSheet`). */
export const PHONE = matchMedia(
    `(pointer: coarse) and ((max-width: 699px) or (max-height: 500px)) and (not (${TOUCH_WIDE_QUERY}))`,
);

/** What the device keeps for a person: the open widgets and their places, and each widget's own memory. */
const LAYOUT = "widgets";
const memoryKey = (id) => `widget-memory.${id}`;
const MEMORY_MAX = 65536;
const form = () => (PHONE.matches ? "phone" : "wide");

let loadedFor = null;
/** Signed out, or about to be: no widget shows, also when the request for it fails. */
let over = false;
/** The text this tab last read or wrote: another tab of the device can have changed it since. */
let lastRaw = null;

function read(raw) {
    lastRaw = raw;

    try {
        return readWidgets(JSON.parse(raw), validWidget);
    } catch {
        return NO_WIDGETS;
    }
}

/** This person's layout on this device. Nothing before the server says who it is. */
export function widgets() {
    const person = store.state.me?.id ?? null;

    if (person === null || over) {
        return NO_WIDGETS;
    }

    if (loadedFor !== person) {
        loadedFor = person;
        const raw = personStorage.get(LAYOUT);

        store.state.widgets = read(raw);

        if (raw === null) {
            const panels = panelWidgets();

            if (panels.length > 0) {
                // Not while something draws: this is asked for in the middle of it.
                store.state.widgets = fromPanels(panels);
                queueMicrotask(() => loadedFor === person && save(store.state.widgets));
            } else {
                void restore(person);
            }
        }
    }

    return store.state.widgets;
}

/**
 * The first start after the update: the widgets that the sessions showed as a panel, before widgets were outside them.
 * The one that showed last stands at the right, and the others are pills, so that the app does not fill up.
 */
const fromPanels = (panels) => ({
    ...NO_WIDGETS,
    widgets: panels.map(({ id, version }, at) => ({
        id,
        version,
        place: "right",
        back: "right",
        folded: at < panels.length - 1,
    })),
    docks: { right: { active: panels.at(-1).id } },
});

/** This device keeps nothing: take what the server has, unless the person opened something first. */
async function restore(person) {
    const kept = await keptLayout(form()).catch(() => null);
    const layout = readWidgets(kept, validWidget);

    if (
        layout.widgets.length > 0 &&
        store.state.me?.id === person &&
        store.state.widgets.widgets.length === 0 &&
        personStorage.get(LAYOUT) === null
    ) {
        save(layout);
    }
}

addEventListener("pocket:signedOut", () => {
    over = true;
    drafts.clear();
    // Drawn again without them. Nothing is saved: the server keeps the layout for the next sign-in.
    store.set({ widgets: NO_WIDGETS, widgetSheet: null });
});

// Two tabs of a browser are one device: the newest change wins.
addEventListener("focus", () => {
    const raw = loadedFor === null ? null : personStorage.get(LAYOUT);

    if (raw !== null && raw !== lastRaw) {
        const drafts = store.state.widgets.widgets.filter((each) => each.draft);
        const next = read(raw);

        store.set({ widgets: { ...next, widgets: [...next.widgets, ...drafts] } });
    }
});

function save(layout) {
    if (over) {
        return;
    }

    // A widget that Pi is still writing is nobody's to keep.
    const kept = { ...layout, widgets: layout.widgets.filter((each) => !each.draft) };
    const raw = JSON.stringify(kept);

    if (raw !== (lastRaw ?? JSON.stringify(NO_WIDGETS))) {
        lastRaw = raw;
        personStorage.set(LAYOUT, raw);
        syncLayout(form(), kept);
    }

    store.set({ widgets: layout });
}

export const widgetOf = (id, layout = widgets()) => layout.widgets.find((each) => each.id === id);

/** The detached windows open now, by widget (`widget-layer.js` opens and closes them). */
export const windows = new Map();

/** A widget's place now: the dock it came from when its window went with a reload, as only a click opens one. */
export const placeNow = (each) =>
    each.place === "window" && !windows.has(each.id) ? each.back : each.place;

/** The widget in front in `dock`: the one kept, else the last one there that is not folded. */
export function activeIn(dock, layout = widgets()) {
    const here = layout.widgets.filter((each) => placeNow(each) === dock && !each.folded);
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

const NO_SHEET = { sheet: null, launcher: false, drawer: false };

/** A new entry at the end, or in the place of the entry `from`. */
function put(layout, entry, from, front) {
    return {
        ...layout,
        widgets: layout.widgets.some((each) => each.id === from)
            ? layout.widgets.map((each) => (each.id === from ? entry : each))
            : [...layout.widgets, entry],
        docks: front ? withDock(layout, entry.place, { active: entry.id }) : layout.docks,
    };
}

/**
 * Open a saved widget, or bring it to the front. It belongs to the person, not to the session on the screen. With
 * `focus: false` nobody clicked: it shows in a dock, behind the tab in front there, or as a pill where there is no room.
 * `folded`: as a pill. `from` is the key of the draft whose box it takes.
 */
export function openWidget(id, version = null, { place, focus = true, folded = false, from } = {}) {
    if (!validWidget(id, version)) {
        notify("error", "This widget link is invalid.");

        return;
    }

    // The sign-out failed, and this tab already let go of everything.
    if (over) {
        notify("info", "Reload Pi Pocket to open widgets again.");

        return;
    }

    const layout = widgets();
    const old = widgetOf(id, layout);
    const draft = from === undefined ? undefined : widgetOf(draftId(from), layout);

    if (old && !focus) {
        closeDraft(from);

        return;
    }

    const base = old ?? { id, back: "right", ...draft };
    const wanted = place ?? base.place ?? "right";
    const entry = {
        ...base,
        id,
        version,
        place: focus || DOCKS.includes(wanted) ? wanted : "right",
        folded: draft?.folded ?? folded,
    };

    delete entry.draft;

    if (entry.place !== "window") {
        entry.back = entry.place;
    }

    const front =
        focus ||
        activeIn(entry.place, layout) === null ||
        (draft !== undefined && activeIn(entry.place, layout) === draft.id);

    if (draft) {
        boxes.set(id, draft.id);
        veils.set(id, drafts.get(draft.id));
        drafts.delete(draft.id);
    }

    save(put(layout, entry, (old ?? draft)?.id, front));

    if (focus) {
        store.set({ ...NO_SHEET, widgetSheet: PHONE.matches ? id : null });
    }
}

// ─── Drafts ──────────────────────────────────────────────────────────────────────

const draftId = (key) => `draft:${key}`;
const drafts = new Map();

/** What a draft shows: `{ name, render }`. */
export const draftOf = (id) => drafts.get(id);

/** The widgets that took a draft's box: the box's key, and what covers the page until it has drawn. */
const boxes = new Map();
const veils = new Map();

/** What names a widget's box in the page for as long as it is open: a draft and the widget it became share one. */
export const boxKey = (id) => boxes.get(id) ?? id;
export const veilOf = (id) => veils.get(id);

export function liftVeil(id) {
    if (veils.delete(id)) {
        store.set({});
    }
}

/** A widget that Pi writes now and that has no id yet. `render()` gives what its box shows. It is not kept. */
export function openDraft(key, { name, render }) {
    const id = draftId(key);
    const layout = widgets();
    const known = drafts.has(id);

    drafts.set(id, { name, render });

    if (known) {
        store.set({});

        return;
    }

    const entry = { id, draft: true, version: null, place: "right", back: "right", folded: false };

    save(put(layout, entry, id, activeIn("right", layout) === null));
}

export const closeDraft = (key) => key !== undefined && closeWidget(draftId(key));

export function closeWidget(id) {
    const layout = widgets();

    drafts.delete(id);
    boxes.delete(id);
    veils.delete(id);

    if (widgetOf(id, layout)) {
        save({ ...layout, widgets: layout.widgets.filter((each) => each.id !== id) });
    }
}

/** The memory of a page with live data is its own, by its hash: another version must not read what this one was allowed. */
const memoryName = (id, own) => (own === null ? id : `${id}@${own}`);

/** What a widget's page keeps on this device: it survives a reload and a move to a different window. */
export function widgetMemory(id, own = null) {
    try {
        return JSON.parse(personStorage.get(memoryKey(memoryName(id, own))));
    } catch {
        return null;
    }
}

/** The widgets that keep something here, the newest last. */
const MEMORIES = "widget-memories";
const MEMORIES_MAX = 100;

/** It stays when the widget closes, as another tab can have it open. The one not written for longest goes first. */
export function keepWidgetMemory(id, json, own = null) {
    if (typeof json !== "string" || json.length > MEMORY_MAX || !widgetOf(id)) {
        return;
    }

    const name = memoryName(id, own);

    personStorage.set(memoryKey(name), json === "null" ? null : json);

    let known;

    try {
        known = JSON.parse(personStorage.get(MEMORIES) ?? "[]");
    } catch {
        known = [];
    }

    if (known.at?.(-1) === name) {
        return;
    }

    const all = [...(Array.isArray(known) ? known : []).filter((each) => each !== name), name];

    for (const old of all.splice(0, Math.max(0, all.length - MEMORIES_MAX))) {
        personStorage.set(memoryKey(old), null);
    }

    personStorage.set(MEMORIES, JSON.stringify(all));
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
    // A window needs a click in the app, so a link cannot ask for one.
    const place = [...DOCKS, "float"].find((each) => each === params.get("place"));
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

            openWidget(id, version, { place });
        }
    });
}
