// Panels and sheets: the panel each session shows beside its conversation, kept for the tab and the device
// (`panel-layout.js`), the People panel where it docks, and the sheet open.
import { store } from "./store-state.js";
import { personStorage } from "./person-storage.js";
import {
    keptLayout,
    layoutOf,
    layoutPairs,
    layoutPatch,
    legacyLayout,
    LEGACY_KEYS,
    NO_LAYOUT,
    remember,
    sameLayout,
} from "./panel-layout.js";

// ─── Each session's panel ──────────────────────────────────────────────────────────

/**
 * Where the panel each session shows is kept (`panel-layout.js`), as `[id, layout]` pairs, the one shown longest ago
 * first: the tab's in `sessionStorage`, with whose they are, and the device's in `personStorage`, for a tab that never
 * showed the session. Another account in this browser sees neither. They are small: ids and panel names.
 */
const TAB_LAYOUTS = "pocket.layouts";
const DEVICE_LAYOUTS = "layouts";

const layoutPerson = () => store.state.me?.id ?? null;

function tabLayouts() {
    try {
        const kept = JSON.parse(sessionStorage.getItem(TAB_LAYOUTS));

        return kept?.person === layoutPerson() ? layoutPairs(kept.pairs) : [];
    } catch {
        return [];
    }
}

function deviceLayouts() {
    try {
        return layoutPairs(JSON.parse(personStorage.get(DEVICE_LAYOUTS)));
    } catch {
        return [];
    }
}

/** Set at sign-out, in this tab or another: the device keeps no more layouts (`pocket:signedOut`). */
let layoutsStopped = false;

/** Whether `id` keeps a layout: a session does; home and PiP's conversation, open as a board, do not. */
const keepsLayout = (id, state = store.state) => id !== null && id !== state.pip?.id;

/**
 * The panel `id` showed when it was left: in this tab, else on this device, else none. An extension's panel shows only
 * while the server lists its module: one turned off since is kept for when it comes back.
 */
export function layoutFor(id) {
    if (!keepsLayout(id) || layoutPerson() === null) {
        return NO_LAYOUT;
    }

    const kept =
        keptLayout(tabLayouts(), id) ?? (layoutsStopped ? null : keptLayout(deviceLayouts(), id));
    const listed = store.state.server?.ui;

    if (
        kept === null ||
        (kept.panel === "ext" &&
            Array.isArray(listed) &&
            !listed.some((each) => each.module === kept.ext.module))
    ) {
        return NO_LAYOUT;
    }

    return kept;
}

/** Keep the panel `id` shows now, for this tab and the device: the device keeps only a panel, not "none". */
function keepLayout(id, layout) {
    const person = layoutPerson();

    if (person === null) {
        return;
    }

    const pairs = remember(tabLayouts(), id, layout);

    try {
        sessionStorage.setItem(TAB_LAYOUTS, JSON.stringify({ person, pairs }));
    } catch {
        // Storage full or refused: the session shows no panel next time.
    }

    if (!layoutsStopped) {
        const device = remember(deviceLayouts(), id, layout, { keepNone: false });

        personStorage.set(DEVICE_LAYOUTS, device.length === 0 ? null : JSON.stringify(device));
    }
}

/**
 * The panel the page shows once it knows who is signed in. A tab that kept one panel for every session (before layouts
 * were a session's) gives it to the session it shows, once.
 */
export function firstLayout() {
    const id = store.state.conversationId;
    const legacy = legacyLayout((key) => sessionStorage.getItem(key));

    for (const key of LEGACY_KEYS) {
        sessionStorage.removeItem(key);
    }

    if (legacy !== null && id !== null && keptLayout(tabLayouts(), id) === null) {
        keepLayout(id, legacy);
    }

    return layoutFor(id);
}

/**
 * PiP's id comes with the connection, after the first layout: a panel kept for its conversation before then (the old
 * global panel handed over on a PiP board) is dropped, and does not show on it.
 */
export function pipLayout(pip) {
    const id = pip?.id;

    if (id === undefined || id === store.state.pip?.id || layoutPerson() === null) {
        return {};
    }

    keepLayout(id, NO_LAYOUT);

    return id === store.state.conversationId ? layoutPatch(NO_LAYOUT) : {};
}

/** The session and layout last kept: a change to either keeps the layout again. */
let layoutShown = { id: null, layout: NO_LAYOUT };

// A panel opened or closed is kept for the session at once, so a reload or a visit later shows it again. Going to another
// session shows the layout kept for it; one opened on the way there (a chat docked as People) is kept too. PiP's
// conversation keeps none: opened again (as a board), it shows PiP, not a panel left over it.
function followLayout(state) {
    const id = state.conversationId;
    const layout = layoutOf(state);

    if (id === layoutShown.id && sameLayout(layout, layoutShown.layout)) {
        return;
    }

    const moved = id !== layoutShown.id;

    layoutShown = { id, layout };

    if (keepsLayout(id, state) && !state.missing && !(moved && sameLayout(layout, layoutFor(id)))) {
        keepLayout(id, layout);
    }
}

addEventListener("pocket:signedOut", () => {
    layoutsStopped = true;

    personStorage.set(DEVICE_LAYOUTS, null);

    try {
        sessionStorage.removeItem(TAB_LAYOUTS);
    } catch {
        // Refused: it is another person's to read no more.
    }
});

layoutShown = { id: store.state.conversationId, layout: layoutOf(store.state) };
store.subscribe(followLayout);

// ─── The People panel ──────────────────────────────────────────────────────────────

/** Wide enough for the session list, the conversation, and a panel beside it: where the Browser panel docks too. */
const PEOPLE_DOCK = matchMedia("(min-width: 1100px)");

/**
 * Panels (People, Browser, Files) dock beside the conversation now; narrower, the Browser panel and the Files tile cover
 * the screen, and back closes them. A change re-renders (below).
 */
export const panelsBeside = () => PEOPLE_DOCK.matches;

/** The People panel shows beside the conversation now. */
export function peopleDocked(state = store.state) {
    return (
        state.peopleOpen &&
        PEOPLE_DOCK.matches &&
        Boolean(state.server?.chat) &&
        state.conversationId !== null &&
        !state.missing
    );
}

/**
 * What showing a sheet changes. On wide screens the chat docks beside the conversation instead, as the People panel, and
 * takes the Browser panel's place: both beside the conversation leave it too narrow.
 */
export function sheetChange(sheet, state) {
    // Running now was a sheet; it is a board in the conversation's place now, wherever an old caller asks for it.
    if (sheet?.type === "running") {
        return { sheet: null, board: "running", boardAgents: null, page: null };
    }

    if (sheet?.type !== "chat" || !PEOPLE_DOCK.matches) {
        return { sheet };
    }

    return {
        sheet: null,
        peopleOpen: true,
        browserOpen: false,
        filesOpen: false,
        extPanel: null,
        peopleAsk: {
            tab: sheet.tab ?? null,
            highlight: sheet.highlight ?? null,
            n: state.peopleAsk.n + 1,
        },
    };
}

/**
 * The Files tile shows now: asked for, in a conversation, for someone who can steer, and not in the Browser panel's
 * place (one panel at a time). `App` draws it by this, and `openFile` opens files in it by this.
 */
export function filesShown(state = store.state) {
    // `browserAvailable()` (browser.js), which imports this module.
    const browsing =
        state.browserOpen && state.server?.extensions?.includes("pocket-browser") === true;

    return (
        state.filesOpen &&
        state.conversationId !== null &&
        !state.missing &&
        state.me?.role !== "viewer" &&
        !browsing
    );
}

/** Show the conversation for this visit without changing the Files layout that normal navigation restores. */
export function skipCoveringFiles() {
    const state = store.state;

    if (!panelsBeside() && filesShown(state)) {
        const patch = { filesOpen: false };

        // Mark the temporary layout as seen so followLayout does not save it over the person's choice.
        layoutShown = { id: state.conversationId, layout: layoutOf({ ...state, ...patch }) };
        store.set(patch);
    }
}

/** Hide the People panel. Showing it is `openSheet({ type: "chat" })`, which docks it on wide screens. */
export function closePeople() {
    // Its active border goes to the conversation, not nowhere.
    if (document.documentElement.dataset.focus === "people-panel") {
        document.documentElement.dataset.focus = "pane";
    }

    store.set({ peopleOpen: false });
}

// A window widened with the chat open as a sheet docks it. One narrowed hides the panel until it is wide again.
PEOPLE_DOCK.addEventListener("change", () => {
    const { sheet } = store.state;

    if (PEOPLE_DOCK.matches && sheet?.type === "chat") {
        openSheet(sheet);
    } else {
        store.set({});
    }
});

export function openSheet(sheet) {
    store.set((state) => ({ ...sheetChange(sheet, state), drawer: false }));
}

/** A rail or top-bar trigger starts a new navigation trail. Tapping the open destination closes it. */
export function toggleNavigation(sheet) {
    const current = store.state.sheet;

    if (current?.type === sheet.type && current.section === sheet.section) {
        closeSheet();
    } else {
        openSheet({ ...sheet, navigationRoot: true });
    }
}

/** Open the chat to discuss a transcript message: the next chat message quotes it. */
export function discuss(entryId, text) {
    store.set((state) => ({
        chatQuote: { entryId, text },
        ...sheetChange({ type: "chat" }, state),
        drawer: false,
    }));
}

export function closeSheet() {
    store.set({ sheet: null });
}
