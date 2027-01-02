// Appearance: the theme (a folder of CSS the server lists, `themes.ts`), the colors (Omarchy palettes as CSS variables,
// a theme folder's own, or "Follow desktop": the Omarchy theme this machine runs), tiled windows, motion, text size,
// density, and the sidebar's shape. Saved per browser. index.html applies the last look before the first paint from
// `pocket.themeCache`, the theme's stylesheets included, so a reload never flashes another look.
import { applyIcons, reportIconsAs } from "./app-icon.js";
import { THEMES } from "./themes.js";
import { activeLayout, editLayout, layoutScope, startLayouts } from "./layout-profiles.js";
import { onSafeModeEnd, safeMode } from "./safe-mode.js";
import { api, store } from "./store.js";
import { hasTabPrefs, keepTabPrefs, settlePrefs, withTabPrefs } from "./tab-look.js";
import { knownFromPage } from "./view-cache.js";
import { LIST_OVER, WIDE } from "./wide.js";

const KEY = "pocket.appearance";
const CACHE = "pocket.themeCache";
const DESKTOP_CACHE = "pocket.desktopTheme";
const PINNED = "pocket.pinned";

/** The colors of a browser that chose none and has no owner's default: Pocket's own greys (`themes.js`). */
export const DEFAULT_COLORS = "pocket-neutral";
/** The palette for colors that are not here: a theme folder that went, or "Desktop" on a machine without one. */
const FALLBACK = "tokyo-night";

/** The app's own look, which every theme builds on. Its folder (`web/themes/pocket/`) is the look; others load theirs instead. */
export const BASE_LOOK = "pocket";

/** The conversation's text size in pixels: anything from MIN_TEXT to MAX_TEXT, in steps of STEP_TEXT. */
export const MIN_TEXT = 10;
export const MAX_TEXT = 32;
export const STEP_TEXT = 0.5;

/** A text size someone typed or saved, kept in range and on a step; the default for one that is not a number. */
export function textSizeOf(value) {
    const size = Number(value);

    if (value === null || value === "" || !Number.isFinite(size)) {
        return 15;
    }

    return Math.min(MAX_TEXT, Math.max(MIN_TEXT, Math.round(size / STEP_TEXT) * STEP_TEXT));
}

const SIDEBAR_WIDTH = 376;

const DEFAULTS = {
    /**
     * The colors: "desktop" follows the Omarchy theme of the machine Pi Pocket runs on; otherwise a key of THEMES, or the
     * id of a theme folder with a colors.toml. (Its name is from before themes were folders.) Until someone chooses, the
     * owner's default, or Pocket neutral.
     */
    theme: DEFAULT_COLORS,
    /** The theme: a theme folder's id, or "pocket", the app's own look. */
    look: BASE_LOOK,
    /** The desktop's wallpaper in the gaps, when following the desktop. */
    wallpaper: false,
    /**
     * "auto" follows the system's reduced-motion setting; "full" is the app's usual motion, "reduced" none, and "fluid"
     * the most: springs, staggered entrances, and layout changes that morph (`motionLevel`).
     */
    motion: "auto",
    /** The conversation's text in pixels, MIN_TEXT to MAX_TEXT; the rest of the app keeps its own sizes. */
    text: 15,
    /** How much room the spacing takes: "comfortable", "compact", or "tight". Font sizes stay. */
    density: "comfortable",
    /** The folder and tags under each title in the session list. Off, a session is one line, and its tooltip has them. */
    sessionDetails: false,
    /**
     * How wide the conversation and the message box are on a wide screen: "comfortable" (the theme's width, which grows
     * with the pane), "wide" (most of the pane), or "full" (all of it).
     */
    width: "comfortable",
    /** The sidebar on wide screens: "open", or "rail" (icons and numbered sessions only). */
    sidebar: "open",
    /**
     * How sessions are switched: false for the sidebar's list; true for tabs, a strip of the numbered sessions above the
     * conversation (`session-tabs.js`), which Appearance pairs with the folded sidebar.
     */
    sessionTabs: false,
    /**
     * Where PiP opens: "floating", a window in the corner (a sheet from the bottom on a phone), over what shows; or
     * "board", its own conversation in the session's place, as a session opens (`pip.js`).
     */
    pip: "floating",
    /** How the session list groups: "priority" (by what needs you), "recent" (by day), or "folder". */
    group: "recent",
    /** What the list's third tab groups by: "folder", or "workspace" (`workspaces.js`), which also adds the switcher. */
    sessionsBy: "folder",
    /** Other sessions' live work as peek tiles beside the session (a strip on narrow screens). Off until turned on. */
    peeks: false,
    /** How fast the last answer came, in the status line under the message box. Off until turned on. */
    speed: false,
    /**
     * Pi's thinking, as "off" (none drawn), "folded" (drawn as a line, or the live thought's chevron, and its words
     * once opened by hand), or "open" (the live thought as it streams, and the finished ones' words). Off until turned
     * on.
     */
    showThinking: "off",
    /** The mode Alt+T and the launcher turn Show thinking on to: the last one that showed it ("folded" or "open"). */
    showThinkingLast: "open",
    /**
     * Pi's thinking and tool calls stay folded into their one line until opened, also while they run and in the newest
     * turn, and a thought alone in its group keeps its words shut; off, the newest turn's groups open as they come. A
     * group opened or closed by hand keeps that choice. Off until turned on.
     */
    foldActivity: false,
    /**
     * A lesson Pi saved, changed, or forgot that still waits for a decision, in an activity group that is folded: "card",
     * its Approve card under the group's line; or "badge", a badge on the line that says how many wait.
     */
    foldedLessons: "card",
    /** A Reply button by words selected in one of Pi's replies, which quotes them in the next message. On by default. */
    quoteReply: true,
    /** PiP's orb by those words, beside Reply if it shows, which asks PiP about them instead. On by default. */
    askPipQuote: true,
    /** How Reply's quotes show: in the box as "fade", "tint", or "ghost", or "separate" strips over it (quote-box.js). */
    quoteStyle: "fade",
    /**
     * Going back to a session that changed while this tab was away: wait behind the loading screen until its updates
     * come, then show it whole. Off, the tab's copy of it shows at once and the updates slide in (`holdsFor` in view-cache.js).
     */
    waitForUpdates: false,
    /** This person's own layout of each slot (`slots.js`): `{ [slot]: { order: [ids], hidden: { [id]: boolean } } }`. */
    layout: {},
    /** The shape of a workspace, never the sessions it shows. */
    split: null,
    /** Shortcut ids pinned directly to the rail (`ext:<module>:<id>` or `core:<id>`), in pin order. */
    railPins: ["core:widgets"],
    /** This person's own keys of actions (`keys.js`): `{ [action id]: "Alt+Shift+E" }`, or null for no key. */
    keys: {},
    /** Assistant mode: hold its shortcut to talk to PiP in a dimmed voice overlay. On by default. */
    assistantMode: true,
    /**
     * Assistant mode's shortcut, `{ code, ctrl, alt, shift, meta }` matched on `event.code`, or null for the platform's
     * default (`assistant-shortcut.js`).
     */
    assistantShortcut: null,
    /** Spoken replies in Assistant mode, when a speech extension (`pocket.speech`) is active. Off by default. */
    assistantSpeak: false,
};

function readJson(key, fallback) {
    try {
        const value = JSON.parse(localStorage.getItem(key) ?? "null");

        return value ?? fallback;
    } catch {
        return fallback;
    }
}

const reduceQuery = matchMedia("(prefers-reduced-motion: reduce)");
/** The system's light or dark, which a theme's pair of palettes follows. */
const lightQuery = matchMedia("(prefers-color-scheme: light)");

/** Set once this browser's saved look has the sidebar's width for the rail beside the list. */
const RAIL_KEY = "pocket.railBeside";
/** Version 1 moved to soft tiles, 2 retired the Places width, 3 saves only explicit resizes. */
const SOFT_KEY = "pocket.softTiles";
/** Set once this browser has the default rail pins: an empty list saved after it is the person's own choice. */
const PINS_KEY = "pocket.railPinsVersion";

/** What this browser saved. Earlier versions stored the default width even without a resize. */
function savedPrefs() {
    const saved = readJson(KEY, {});

    // Show thinking was a switch until it had three choices: true showed every thought open.
    if (typeof saved.showThinking === "boolean") {
        saved.showThinking = saved.showThinking ? "open" : "off";
        localStorage.setItem(KEY, JSON.stringify(saved));
    }

    // Until there were default pins, every browser saved an empty list with its first choice of anything.
    if (localStorage.getItem(PINS_KEY) === null) {
        if (!Array.isArray(saved.railPins) || saved.railPins.length === 0) {
            delete saved.railPins;
        }

        try {
            localStorage.setItem(KEY, JSON.stringify(saved));
            localStorage.setItem(PINS_KEY, "1");
        } catch {
            // Storage is full: this page has the choices, and the next start tries again.
        }
    }

    const version = localStorage.getItem(SOFT_KEY);

    if (version === "3") {
        return saved;
    }

    if (version === null) {
        if (
            saved.sidebarWidth === 324 ||
            (saved.sidebarWidth === 300 && !localStorage.getItem(RAIL_KEY))
        ) {
            delete saved.sidebarWidth;
        }

        if (typeof saved.text === "number") {
            saved.text += 1;
        }

        localStorage.setItem(RAIL_KEY, "1");
    }

    // A width that was the default in a different version is a deliberate choice here.
    if (
        (version === "1" && saved.sidebarWidth === 432) ||
        (version === "2" && saved.sidebarWidth === 344)
    ) {
        delete saved.sidebarWidth;
    }

    localStorage.setItem(KEY, JSON.stringify(saved));
    localStorage.setItem(SOFT_KEY, "3");

    return saved;
}

/**
 * Appearance's Width, past Comfortable: the column's width and the message box's, set inline so they win over a theme's.
 * Each grows with the pane (a percentage of it) and has a floor of today's column, so phones and narrow windows stay as
 * they are.
 */
const WIDTHS = {
    wide: {
        "--transcript-width": "clamp(720px, 92%, 1600px)",
        "--composer-width": "calc(clamp(720px, 92%, 1600px) + 48px)",
    },
    full: { "--transcript-width": "100%", "--composer-width": "100%" },
};

/** Keep previously chosen narrow widths, and allow room for the labeled rail beside a 464px list. */
const sidebarWidth = (p) => `${Math.min(556, Math.max(264, p.sidebarWidth))}px`;

/** This browser's own choices: what it saved, over the defaults. */
let own = { ...DEFAULTS, ...savedPrefs() };

/**
 * What each person who signs in here arranges for themselves, saved by their id (`own.personal`). What the browser saved
 * before that counts for a person who arranged nothing since.
 */
const PERSONAL = ["layout", "railPins", "keys", "split"];

/** Who is signed in: as the server says, or before it did, as the page it sent does. */
const personOf = ({ me }) => (me === undefined ? knownFromPage()?.user.id : me?.id);

function arrangedBy(personal, id) {
    const mine = id !== undefined && Object.hasOwn(personal ?? {}, id) ? personal[id] : null;

    return mine && typeof mine === "object" ? mine : {};
}

/** Personal themes use the existing cache, but only for the person who chose one. */
function cachedTheme() {
    const cached = readJson(CACHE, null);

    return cached?.person === undefined || cached.person === personOf(store.state) ? cached : null;
}

/** Which of the theme (`look`) and the colors (`theme`) this browser's person chose; the rest follow the owner's default. */
const CHOSEN = "pocket.themeChosen";
const chosen = readJson(CHOSEN, null) ?? {
    // From before there were defaults: colors other than the desktop's (then the default) were someone's choice.
    theme: own.theme !== "desktop" && own.theme !== DEFAULTS.theme,
    look: own.look !== DEFAULTS.look,
};

/** The owner's default as the last `hello` said it: it stands until the next one, so a reload paints it from the start. */
const DEFAULT_CACHE = "pocket.themeDefault";

/** The owner's default theme and colors: the server's, or, before it said, the one it said last time. */
const ownerDefault = (state = store.state) =>
    state.server ? (state.server.themeDefault ?? null) : readJson(DEFAULT_CACHE, null);

/** A tiling tap before the server said who this is, `of` the saved view's person: only theirs once it did (`startTheme`). */
let unnamed;

/**
 * Whether windows tile (wide screens' sidebar and conversation with gaps and borders) for the person signed in. What they
 * choose is saved by their id (`tilingBy`), so nobody gets another's choice. `tiling` is what a browser saved before that:
 * it counts only for a person from before, for whom windows tile with nothing saved. A person the server says starts
 * without them (`tilingOff` in `helloUser`) does. Before the server says who this is, as tapped since, or as this browser
 * showed last.
 */
function tiled(state = store.state) {
    const { me } = state;

    if (!me) {
        return unnamed?.tiling ?? cachedTheme()?.attrs?.tiling !== "off";
    }

    return own.tilingBy?.[me.id] ?? (!me.tilingOff && (own.tiling ?? true));
}

/**
 * The look in force: this browser's own, with the owner's default theme and colors where its person chose none, and
 * that person's tiling.
 */
function inForce() {
    const profile = { ...activeLayout() };

    delete profile.views;

    return { ...withTabPrefs(sharedPrefs()), ...profile };
}

/** The same without what only this tab has: an app's look (`tab-look.js`), or a saved layout. */
function sharedPrefs() {
    const fallback = ownerDefault();

    return {
        ...own,
        sidebarWidth: own.sidebarWidth ?? SIDEBAR_WIDTH,
        tiling: tiled(),
        ...(fallback && !chosen.look ? { look: fallback.look } : {}),
        // Colors nobody chose are the owner's default, or else the app's: what this browser saved before it chose none
        // (the desktop's colors, once the default) does not stand.
        ...(chosen.theme ? {} : { theme: fallback ? fallback.colors : DEFAULTS.theme }),
        ...arrangedBy(own.personal, personOf(store.state)),
    };
}

store.set({
    appearance: inForce(),
    desktopTheme: readJson(DESKTOP_CACHE, null),
    pinned: readJson(PINNED, []),
});

export const prefs = () => store.state.appearance;

/** Show thinking's choices, as Appearance lists them: its mode, and its name there. */
export const THINKING_MODES = [
    ["off", "Off"],
    ["folded", "Folded"],
    ["open", "Open"],
];

/** Show thinking's name in a notice: "Show thinking: Folded." */
export const thinkingName = (mode) =>
    THINKING_MODES.find(([value]) => value === mode)?.[1] ?? "Off";

/**
 * Show thinking off, or back to the way it showed last (Appearance's Folded or Open), for Alt+T and the launcher. Returns
 * the mode it is now, for the notice.
 */
export function toggleThinking() {
    const mode = prefs().showThinking;
    const next = mode === "off" ? (prefs().showThinkingLast ?? "open") : "off";

    setPrefs({ showThinking: next, showThinkingLast: mode === "off" ? next : mode });

    return next;
}

/** The settings that move the windows: with Fluid motion, changing one morphs the layout (`morph`). */
const MORPHS = new Set(["sidebar", "width", "tiling"]);
let morphing = false;
let morphs = 0;

/**
 * Make `change` a view transition in which the windows slide and resize into their new places (style.css,
 * `layout-vt`), and say whether it did: only with Fluid motion, in a browser that has view transitions, on a page in
 * view, with nothing over the windows. The change itself comes a frame later, once the old layout is captured.
 */
function morph(change) {
    if (
        morphing ||
        motionLevel() !== "fluid" ||
        typeof document.startViewTransition !== "function" ||
        document.visibilityState !== "visible" ||
        // The windows would draw over a sheet, the launcher, or Assistant mode while they move: change at once.
        document.querySelector(".overlay, .launcher-overlay, .assistant-overlay")
    ) {
        return false;
    }

    const root = document.documentElement;
    // A second change while one runs skips the first; only the newest one takes the class off when it ends.
    const mine = ++morphs;

    root.classList.add("layout-vt");
    const run = document.startViewTransition(async () => {
        morphing = true;

        try {
            change();
        } finally {
            morphing = false;
        }

        // The store renders in a microtask; let it finish before the new layout is captured.
        await new Promise((resolve) => setTimeout(resolve, 0));
    });

    settleTransition(run, () => mine === morphs && root.classList.remove("layout-vt"));

    return true;
}

/** The rail pins as another tab can have saved them since this one started. */
function latestPins() {
    if (activeLayout()) {
        return railPins();
    }

    const saved = readJson(KEY, {});
    const { railPins: pins = saved.railPins } = arrangedBy(saved.personal, personOf(store.state));

    return Array.isArray(pins) ? (withTabPrefs({ railPins: pins }).railPins ?? pins) : railPins();
}

/** `tab`: what `patch` changes holds in this tab only (the look of an app, `tab-look.js`). */
export function setPrefs(patch, { personalTheme = false, tab = false } = {}) {
    const moved = Object.keys(patch).some((key) => MORPHS.has(key) && patch[key] !== prefs()[key]);

    const scope = layoutScope();

    if (moved && morph(() => scope === layoutScope() && setPrefs(patch, { personalTheme, tab }))) {
        return;
    }

    const given = editLayout(patch);

    if (tab) {
        keepTabPrefs(given, sharedPrefs());
    }

    if (tab || (activeLayout() && !Object.keys(given).length)) {
        store.set({ appearance: inForce() });
        apply();

        return;
    }

    const { tiling, ...rest } = settlePrefs(given, sharedPrefs());
    const id = personOf(store.state);
    const arrangement = {};
    const saved = readJson(KEY, {});
    const { tilingBy, personal, railPins, layout } = saved;
    const mine = arrangedBy(personal, id);
    // A later tap on a setting Pi changed replaces the personal choice, not the browser default.
    const fields = PERSONAL.concat(["look", "theme"].filter((key) => personalTheme || key in mine));

    for (const key of fields) {
        if (id !== undefined && key in rest) {
            arrangement[key] = rest[key];
            delete rest[key];
        }
    }

    // Keep both the personal choices and the older browser defaults that another tab may have
    // changed. Never promote this person's effective pins or layout to everyone else's defaults.
    own = {
        ...own,
        ...(personalTheme ? saved : {}),
        tilingBy,
        personal,
        railPins: Array.isArray(railPins) ? railPins : own.railPins,
        layout: layout ?? own.layout,
        ...rest,
    };

    if (Object.keys(arrangement).length > 0) {
        const next = { ...mine, ...arrangement };

        for (const key of ["look", "theme"]) {
            if (next[key] === undefined) {
                delete next[key];
            }
        }

        own.personal = { ...personal, [id]: next };
    }

    // Tiling is its person's, not the browser's (`tiled`): the `tiling` saved before stays as it was.
    if (tiling !== undefined) {
        const { me } = store.state;

        if (me) {
            own.tilingBy = { ...own.tilingBy, [me.id]: tiling };
        } else {
            unnamed = { tiling, of: knownFromPage()?.user.id };
        }
    }

    // Choosing the theme or the colors makes them this browser's own: the owner's default no longer moves them.
    for (const key of ["look", "theme"]) {
        if (key in rest) {
            chosen[key] = true;
            localStorage.setItem(CHOSEN, JSON.stringify(chosen));
        }
    }

    localStorage.setItem(KEY, JSON.stringify(own));
    store.set({ appearance: inForce() });
    apply();
}

/** The owner's default for browsers that have not chosen (`hello`), or null. */
export const themeDefault = () => store.state.server?.themeDefault ?? null;

// ─── Pinned sessions (this browser) ──────────────────────────────────────────────

/** The pinned ids as a set, made again only when the list changes: rows ask for each session as they draw. */
let pinnedSet = { list: null, set: new Set() };

export function isPinned(id) {
    const list = store.state.pinned;

    if (pinnedSet.list !== list) {
        pinnedSet = { list, set: new Set(list) };
    }

    return pinnedSet.set.has(id);
}

export function togglePin(id) {
    const pinned = isPinned(id)
        ? store.state.pinned.filter((each) => each !== id)
        : [...store.state.pinned, id];

    localStorage.setItem(PINNED, JSON.stringify(pinned));
    store.set({ pinned });
}

export function movePin(id, last) {
    if (!isPinned(id)) {
        return;
    }

    const others = store.state.pinned.filter((each) => each !== id);
    const pinned = last ? [...others, id] : [id, ...others];

    localStorage.setItem(PINNED, JSON.stringify(pinned));
    store.set({ pinned });
}

/** Whether the rail stands alone: the person folded the list, or there is no room for it beside the conversation. */
export const listFolded = () => LIST_OVER.matches || prefs().sidebar === "rail";

/** Show or hide the session list: beside the conversation, or over it where there is no room (the drawer). */
export function toggleList() {
    if (WIDE.matches && !LIST_OVER.matches) {
        setPrefs({ sidebar: prefs().sidebar === "rail" ? "open" : "rail" });
    } else {
        store.set({ drawer: !store.state.drawer });
    }
}

// ─── Pinned rail shortcuts (this person's, in this browser) ──────────────────────────

/** Shortcut ids pinned to the rail, in pin order. */
export function railPins() {
    const list = prefs().railPins;

    return Array.isArray(list) ? list : [];
}

/** Whether shortcut `id` is pinned directly to the rail. */
export function isRailPinned(id) {
    return railPins().includes(id);
}

/** Pin or unpin shortcut `id` on the rail. */
export function toggleRailPin(id) {
    const others = latestPins().filter((each) => each !== id);

    // What this tab shows decides which of the two the tap meant.
    setPrefs({ railPins: isRailPinned(id) ? others : [...others, id] });
}

/** Whether the rail has other pins than the app starts with. */
export const railPinsChanged = () => railPins().join() !== DEFAULTS.railPins.join();

export const resetRailPins = () => setPrefs({ railPins: DEFAULTS.railPins });

// ─── Keys of actions (this person's, in this browser) ───────────────────────────────

/** Change this person's keys with `change`, which gets them as another tab can have saved them since. */
export function changeKeys(change) {
    const saved = readJson(KEY, {});
    const { keys = saved.keys } = arrangedBy(saved.personal, personOf(store.state));

    setPrefs({ keys: change({ ...keys }) });
}

// ─── Palettes ───────────────────────────────────────────────────────────────────

/** The palette a theme id means: a bundled theme, or the desktop's (falling back when there is none). */
export function paletteOf(id = prefs().theme) {
    if (id === "desktop") {
        const desktop = store.state.desktopTheme;

        if (desktop?.colors) {
            return {
                id: "desktop",
                name:
                    (Object.hasOwn(THEMES, desktop.name) && THEMES[desktop.name].name) ||
                    desktop.name,
                colors: desktop.colors,
                desktop: true,
            };
        }

        return { id: FALLBACK, ...THEMES[FALLBACK] };
    }

    // Own ids only: a folder named "constructor" is no palette of the app's.
    if (Object.hasOwn(THEMES, id)) {
        return { id, ...THEMES[id] };
    }

    const folder = folderColors(id);

    return folder ?? { id: FALLBACK, ...THEMES[FALLBACK] };
}

/** A theme folder's palette, when the server lists one by that id that can be used. */
function folderColors(id) {
    const [base, half] = id.split("@");
    const folder = store.state.themeList?.find(
        (each) => each.id === base && each.usable && each.colors,
    );

    if (!folder) {
        return undefined;
    }

    // A pair (colors.toml and colors-light.toml): the half asked for, or the one the system's light or dark asks for.
    const light =
        folder.colorsLight !== undefined &&
        (half === "light" || (half === undefined && lightQuery.matches));

    return {
        id,
        name: folder.colorsLight && half ? `${folder.name} · ${half}` : folder.name,
        colors: light ? folder.colorsLight : folder.colors,
        folder: true,
        pair: folder.colorsLight !== undefined && half === undefined,
    };
}

/**
 * Whether the palette `id` names is known here yet: one that comes with the app, the desktop's, or any once the server
 * listed its theme folders. Until then, the palette index.html put on the page from the cache stays.
 */
const paletteKnown = (id) => id === "desktop" || Object.hasOwn(THEMES, id) || themesListed();

/** The server listed its theme folders (`hello`). */
const themesListed = () => Array.isArray(store.state.themeList);

// ─── Theme folders ──────────────────────────────────────────────────────────────

/**
 * The theme folder this browser uses: the one it chose, if the server offers it, and Pocket's own when it lists one
 * with a stylesheet (a server that does not leaves the app's own CSS as it is). None in safe mode.
 */
function lookOf(id = prefs().look) {
    if (safeMode()) {
        return null;
    }

    const usable = (each) => each.usable && each.css.length > 0;
    const list = store.state.themeList ?? [];

    // A chosen theme that is gone or cannot load falls back to Pocket's own look, which is a theme folder too.
    return (
        list.find((each) => each.id === id && usable(each)) ??
        list.find((each) => each.id === BASE_LOOK && usable(each)) ??
        null
    );
}

/** The stylesheets of the theme this tab shows, or null while the server has not listed them yet. */
function themeSheets() {
    if (safeMode()) {
        return [];
    }

    return themesListed() ? (lookOf()?.css ?? []) : null;
}

/** Settles once the newest theme's stylesheets loaded (or failed to). */
let sheetsLoaded = Promise.resolve();

/** Whether the newest theme's stylesheet is the only one in the page. */
const sheetsSettled = () => document.querySelectorAll("style[data-urls]").length <= 1;

/**
 * Put a theme's stylesheets in the theme layer: the new ones load beside the old, which go once they did, so nothing
 * shows the app without a theme between two. The element holding them is `#pocket-theme`, as index.html names the one
 * it writes before the first paint.
 */
function loadSheets(urls) {
    const key = JSON.stringify(urls);
    const current = document.getElementById("pocket-theme");

    if ((current?.dataset.urls ?? "[]") === key) {
        return sheetsLoaded;
    }

    const next = document.createElement("style");

    next.dataset.urls = key;
    next.textContent = urls.map((url) => `@import url("${url}") layer(theme);`).join("\n");
    current?.removeAttribute("id");
    next.id = "pocket-theme";

    const old = () => {
        for (const each of document.querySelectorAll("style[data-urls]")) {
            if (each !== document.getElementById("pocket-theme")) {
                each.remove();
            }
        }
    };

    if (urls.length === 0) {
        document.head.append(next);
        old();
        requestAnimationFrame(() => document.dispatchEvent(new Event("pocket:theme")));
        sheetsLoaded = Promise.resolve();

        return sheetsLoaded;
    }

    sheetsLoaded = new Promise((resolve) => {
        let settled = false;
        let late = false;

        const update = () => {
            old();
            // What reads where things are laid out (`useSide`) looks again.
            document.dispatchEvent(new Event("pocket:theme"));
        };

        const cleanup = () => {
            clearTimeout(timer);
            next.removeEventListener("load", real);
            next.removeEventListener("error", real);
        };

        const real = (event) => {
            if (!settled) {
                settled = true;
                cleanup();
                update();
                resolve(event.type === "load");
            } else if (late) {
                late = false;
                cleanup();

                if (next === document.getElementById("pocket-theme")) {
                    update();
                }
            }
        };

        // A server that does not answer: show what there is, and let a late load update it again.
        const timer = setTimeout(() => {
            if (settled) {
                return;
            }

            settled = true;
            late = true;
            update();
            resolve(false);
        }, 4000);

        next.addEventListener("load", real);
        next.addEventListener("error", real);
    });
    document.head.append(next);

    return sheetsLoaded;
}

const lookChoice = (id, folder) => ({ look: id, ...(folder?.colors ? { theme: id } : {}) });

/** The owner's in-chat choice. Keep an unset choice unset on Undo so that it follows future defaults again. */
export function choosePersonalTheme(folder) {
    const { id } = folder;
    const person = personOf(store.state);
    const scope = layoutScope();
    const saved = () => activeLayout() ?? arrangedBy(readJson(KEY, {}).personal, person);
    const before = saved();
    const patch = colorsOnly(folder) ? { theme: id } : lookChoice(id, folder);
    const keys = Object.keys(patch).filter((key) => prefs()[key] !== patch[key]);

    if (!keys.length) {
        return null;
    }

    const select = (source, fields) =>
        setPrefs(Object.fromEntries(fields.map((key) => [key, source[key]])), {
            personalTheme: true,
        });

    select(patch, keys);

    return {
        loaded: sheetsLoaded,
        undo() {
            if (person !== personOf(store.state) || scope !== layoutScope()) {
                return;
            }

            const now = saved();
            const unchanged = keys.filter((key) => now[key] === patch[key]);

            if (unchanged.length) {
                select(before, unchanged);
            }
        },
    };
}

/** Switch to the theme folder `id` (or "pocket"), with the reveal; a theme with colors of its own brings them too. */
export function chooseLook(id, event) {
    const at =
        event && "clientX" in event && (event.clientX || event.clientY)
            ? { x: event.clientX, y: event.clientY }
            : undefined;

    if (id === prefs().look) {
        return;
    }

    const look = store.state.themeList?.find((each) => each.id === id);

    transition(() => {
        setPrefs(lookChoice(id, look));

        return sheetsLoaded;
    }, at);
}

/**
 * The look in use, in words: the theme's name, and the colors' when they are not the theme's own ("Lantern", "Pocket ·
 * Gruvbox"). For the menu's Appearance row and the home screen.
 */
export function lookLabel() {
    const look = lookOf();
    const palette = paletteOf();
    const colors = palette.desktop ? `${palette.name} (desktop)` : palette.name;

    // Pocket with the colors it starts with is "Pocket", as a theme with its own colors is named once.
    return (look && prefs().theme.split("@")[0] === look.id) ||
        (prefs().look === BASE_LOOK && palette.id === DEFAULT_COLORS)
        ? (look?.name ?? "Pocket")
        : `${look?.name ?? "Pocket"} · ${colors}`;
}

/** Theme folders that change the look, in the order the server lists them: the app's own first. */
export function lookIds() {
    return [
        BASE_LOOK,
        ...(store.state.themeList ?? [])
            .filter(
                (each) =>
                    each.id !== BASE_LOOK &&
                    (each.css.length > 0 || !each.usable) &&
                    !colorsOnly(each),
            )
            .map((each) => each.id),
    ];
}

/** A theme folder with colors and no CSS: it shows under Colors only. */
export const colorsOnly = (each) =>
    each.css.length === 0 && each.colors !== undefined && each.usable;

/** Theme folders' palettes, after the app's own: their ids. */
export function folderPaletteIds() {
    return (store.state.themeList ?? [])
        .filter((each) => each.usable && each.colors && each.id !== BASE_LOOK)
        .flatMap((each) =>
            each.colorsLight ? [each.id, `${each.id}@dark`, `${each.id}@light`] : [each.id],
        );
}

/** CSS variables for a palette. Everything else in style.css mixes from these. */
export function themeVars(palette) {
    const c = palette.colors;
    const pick = (...keys) =>
        keys
            .map((key) => c[key])
            .find((value) => typeof value === "string" && /^#[0-9a-f]{3,8}$/i.test(value));
    const bg = pick("background") ?? "#1a1b26";
    const fg = pick("foreground") ?? "#a9b1d6";
    const accent = pick("accent", "blue") ?? fg;

    return {
        "--o-bg": bg,
        "--o-bg-dark": pick("dark_background") ?? bg,
        "--o-bg-darker": pick("darker_background", "dark_background") ?? bg,
        "--o-bg-light": pick("lighter_background") ?? bg,
        "--o-fg": fg,
        "--o-fg-dim": pick("dark_foreground", "muted") ?? fg,
        "--o-fg-light": pick("light_foreground") ?? fg,
        "--o-fg-bright": pick("bright_foreground") ?? fg,
        "--o-accent": accent,
        "--o-selection": pick("selection", "lighter_background") ?? accent,
        "--o-red": pick("red") ?? "#f7768e",
        "--o-yellow": pick("yellow", "bright_yellow") ?? "#e0af68",
        "--o-orange": pick("orange", "bright_yellow", "yellow") ?? "#ff9e64",
        "--o-green": pick("green") ?? "#9ece6a",
        "--o-cyan": pick("cyan") ?? "#7dcfff",
        "--o-blue": pick("blue", "accent") ?? accent,
        "--o-magenta": pick("magenta") ?? "#bb9af7",
    };
}

/** Variables as an inline style. */
export const varsStyle = (vars) =>
    Object.entries(vars)
        .map(([name, value]) => `${name}:${value}`)
        .join(";");

/**
 * Put a palette's variables in the palette layer (index.html declares the layers): under the theme, which may set them
 * again, and over the app's defaults. Inline they would beat the theme. Variables an older version of this page left
 * inline go.
 */
function setPalette(vars) {
    const root = document.documentElement;
    let style = document.getElementById("pocket-palette");

    if (style === null) {
        style = document.createElement("style");
        style.id = "pocket-palette";
        document.head.append(style);
    }

    const text = `@layer palette{:root{${varsStyle(vars)}}}`;

    if (style.textContent !== text) {
        style.textContent = text;
    }

    for (const name of Object.keys(vars)) {
        root.style.removeProperty(name);
    }
}

export const modeOf = (palette) => (palette.colors.mode === "light" ? "light" : "dark");

/** The motion on the page, from Appearance's choice: "reduced", "full", or "fluid" (chosen only, never by Auto). */
export function motionLevel() {
    const motion = prefs().motion;

    if (motion === "reduced" || (motion === "auto" && reduceQuery.matches)) {
        return "reduced";
    }

    return motion === "fluid" ? "fluid" : "full";
}

const reducedMotion = () => motionLevel() === "reduced";

let previewing = null;

/** The `--o-bg` of the palette on show: the preview's while previewing, else this browser's colors. */
function paletteBackground() {
    const id = previewing ?? prefs().theme;
    const palette = paletteKnown(id) ? paletteOf(id) : null;

    if (palette) {
        return themeVars(palette)["--o-bg"];
    }

    const cached = cachedTheme();
    const half = cached?.pair?.[lightQuery.matches ? "light" : "dark"];

    return half?.palette?.["--o-bg"] ?? cached?.palette?.["--o-bg"];
}

/** Keep the browser's theme-color and color-scheme tags in step with the resolved background and mode. */
function syncBrowserTheme(fallback) {
    const root = document.documentElement;
    const resolved = getComputedStyle(root).getPropertyValue("--bg").trim();
    const color = resolved || fallback;

    if (color) {
        document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
    }

    document
        .querySelector('meta[name="color-scheme"]')
        ?.setAttribute("content", root.dataset.mode || "dark");

    return resolved;
}

/** Whether the cached colors belong to this tab's palette, look, palette values, and stylesheets. */
function cacheIsOurs(cached) {
    const palette = paletteKnown(prefs().theme) ? paletteOf() : null;
    const colors = palette?.id ?? prefs().theme;
    const lookNow = themesListed() ? lookOf() : null;
    const look = themesListed() ? (lookNow?.id ?? BASE_LOOK) : (cached.attrs?.theme ?? BASE_LOOK);
    const pairVars = cached.pair?.[lightQuery.matches ? "light" : "dark"]?.palette;
    const vars = palette ? themeVars(palette) : (pairVars ?? cached.palette);
    const css = themesListed() ? (lookNow?.css ?? []) : (cached.css ?? []);
    const sameVars =
        JSON.stringify(cached.palette) === JSON.stringify(vars) ||
        (pairVars !== undefined && JSON.stringify(pairVars) === JSON.stringify(vars));

    return (
        cached.attrs?.colors === colors &&
        cached.attrs?.theme === look &&
        sameVars &&
        JSON.stringify(cached.css ?? []) === JSON.stringify(css)
    );
}

/** Remember the color the page resolved to, so the next first paint starts with it. */
function rememberColor(resolved) {
    const cached = cachedTheme();

    if (!cached || typeof cached !== "object" || !cacheIsOurs(cached)) {
        return;
    }

    const mode = document.documentElement.dataset.mode === "light" ? "light" : "dark";
    const half = cached.pair?.[mode];

    if (half) {
        if (half.color === resolved && cached.color === resolved) {
            return;
        }

        half.color = resolved;
        cached.color = resolved;
    } else {
        if (cached.color === resolved) {
            return;
        }

        cached.color = resolved;
    }

    localStorage.setItem(CACHE, JSON.stringify(cached));
}

document.addEventListener("pocket:theme", () => {
    const fallback = paletteBackground();
    const resolved = syncBrowserTheme(fallback);

    if (previewing !== null || safeMode() || !sheetsSettled()) {
        return;
    }

    const color = resolved || fallback;

    if (color) {
        rememberColor(color);
    }
});

/** Put the current look on the page: variables, mode, and the switches style.css reads from data attributes. */
export function apply() {
    const root = document.documentElement;
    const p = prefs();
    const cached = cachedTheme() ?? {};
    // Colors of a theme folder before the server listed them: keep what index.html put on the page from the cache.
    const palette = paletteKnown(p.theme) ? paletteOf() : null;
    const systemMode = lightQuery.matches ? "light" : "dark";
    // A pair before the list: the half the system asks for, as index.html painted from the cache.
    const pairHalf = palette || !cached.pair ? null : cached.pair[systemMode];
    const vars = palette
        ? themeVars(palette)
        : (pairHalf?.palette ?? cached.palette ?? themeVars(paletteOf(DEFAULT_COLORS)));

    if (palette || pairHalf) {
        setPalette(vars);
    }

    const sheets = themeSheets();

    if (sheets !== null) {
        loadSheets(sheets);
    }

    const desktop = store.state.desktopTheme;
    // The desktop's wallpaper is the person's choice, so it stays inline and wins; without it, the app's default (none)
    // or the theme's own shows.
    const wallpaper =
        p.theme === "desktop" && p.wallpaper && p.tiling && desktop?.wallpaper
            ? `url("/api/theme/wallpaper?v=${encodeURIComponent(desktop.stamp)}")`
            : null;
    // Width other than Comfortable is the person's choice, inline over the theme's; Comfortable leaves it to the theme.
    const width = WIDTHS[p.width];
    const inline = {
        "--text-size": `${textSizeOf(p.text)}px`,
        "--sidebar-w": sidebarWidth(p),
        ...(wallpaper === null ? {} : { "--wallpaper": wallpaper }),
        ...(width ?? {}),
    };

    if (wallpaper === null) {
        root.style.removeProperty("--wallpaper");
    }

    if (!width) {
        root.style.removeProperty("--transcript-width");
        root.style.removeProperty("--composer-width");
    }

    for (const [name, value] of Object.entries(inline)) {
        root.style.setProperty(name, value);
    }

    const attrs = {
        mode: palette ? modeOf(palette) : pairHalf ? systemMode : (cached.attrs?.mode ?? "dark"),
        // Before the list, the theme index.html painted from the cache stays named, as its stylesheets stay.
        theme: sheets === null ? (cached.attrs?.theme ?? BASE_LOOK) : (lookOf()?.id ?? BASE_LOOK),
        colors: palette?.id ?? cached.attrs?.colors ?? p.theme,
        tiling: p.tiling ? "on" : "off",
        motion: motionLevel(),
        rail: p.sidebar === "rail" || LIST_OVER.matches ? "on" : "off",
        density: p.density,
        width: WIDTHS[p.width] ? p.width : "comfortable",
    };

    previewing = null;
    Object.assign(root.dataset, attrs);

    const resolvedBg = syncBrowserTheme(vars["--o-bg"]);

    applyIcons(vars);
    // In safe mode, or before the list, the theme's stylesheets stay as the cache has them, for the next load.
    const css = sheets === null || safeMode() ? (cached.css ?? []) : sheets;
    const fonts = sheets === null || safeMode() ? (cached.fonts ?? []) : (lookOf()?.fonts ?? []);
    const settled = !safeMode() && sheetsSettled();
    const cachedColor = settled && resolvedBg ? resolvedBg : vars["--o-bg"];
    // A pair of palettes: both halves, so the first paint takes the one the system's light or dark asks for.
    const sameLook =
        cached.attrs?.theme === attrs.theme &&
        cached.attrs?.colors === attrs.colors &&
        JSON.stringify(cached.css ?? []) === JSON.stringify(css);
    const pair = palette?.pair
        ? Object.fromEntries(
              ["dark", "light"].map((half) => {
                  const each = themeVars(paletteOf(`${palette.id}@${half}`));
                  const saved = cached.pair?.[half];
                  const keep =
                      sameLook &&
                      JSON.stringify(saved?.palette) === JSON.stringify(each) &&
                      typeof saved?.color === "string"
                          ? saved.color
                          : null;
                  const halfColor =
                      settled && half === attrs.mode && resolvedBg
                          ? resolvedBg
                          : half !== attrs.mode && keep
                            ? keep
                            : each["--o-bg"];

                  return [half, { palette: each, color: halfColor }];
              }),
          )
        : palette
          ? undefined
          : cached.pair;

    // Every tab starts from this copy: a look that only this tab has does not go in.
    if (hasTabPrefs()) {
        return;
    }

    const person = personOf(store.state);
    const mine = arrangedBy(own.personal, person);

    localStorage.setItem(
        CACHE,
        JSON.stringify({
            ...(activeLayout() || "look" in mine || "theme" in mine ? { person } : {}),
            palette: vars,
            vars: inline,
            attrs,
            color: cachedColor,
            css,
            fonts,
            ...(pair ? { pair } : {}),
        }),
    );
}

/**
 * Change the look with a circle that grows from `at` (a click's place) over the old one, as a view transition. Without
 * view transitions, or with reduced motion, it changes at once.
 */
let transitions = 0;

function transition(change, at) {
    const root = document.documentElement;

    if (
        typeof document.startViewTransition !== "function" ||
        reducedMotion() ||
        document.visibilityState !== "visible"
    ) {
        change();

        return;
    }

    const x = at?.x ?? innerWidth / 2;
    const y = at?.y ?? innerHeight / 2;

    root.style.setProperty("--vt-x", `${x}px`);
    root.style.setProperty("--vt-y", `${y}px`);
    root.style.setProperty(
        "--vt-r",
        `${Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))}px`,
    );
    root.classList.add("theme-vt");
    // A second change while one runs skips the first; only the newest one takes the class off when it ends.
    const mine = ++transitions;
    const scope = layoutScope();
    const run = document.startViewTransition(async () => {
        if (scope !== layoutScope()) {
            return;
        }

        await change();
        // The store renders in a microtask; let it finish before the new look is captured.
        await new Promise((resolve) => setTimeout(resolve, 0));
    });

    settleTransition(run, () => mine === transitions && root.classList.remove("theme-vt"));
}

/** A rapid change can skip a transition: handle each promise, and clean up even when it was skipped. */
function settleTransition(run, clean) {
    run.ready.catch(() => {});
    run.updateCallbackDone.catch(() => {});
    run.finished.then(clean, clean);
}

/** Switch theme, with the reveal starting from where the person clicked. */
export function chooseTheme(id, event) {
    const at =
        event && "clientX" in event && (event.clientX || event.clientY)
            ? { x: event.clientX, y: event.clientY }
            : undefined;

    if (id === prefs().theme) {
        return;
    }

    transition(() => setPrefs({ theme: id }), at);
}

/** Look at a theme without choosing it, as the launcher does while arrowing through themes. null goes back. */
export function preview(id) {
    if (id === previewing) {
        return;
    }

    previewing = id;
    const palette = id === null ? paletteOf() : paletteOf(id);
    const paletteVars = themeVars(palette);

    setPalette(paletteVars);
    document.documentElement.dataset.mode = modeOf(palette);
    const resolved = syncBrowserTheme(paletteVars["--o-bg"]);

    if (id === null && !safeMode() && sheetsSettled()) {
        rememberColor(resolved || paletteVars["--o-bg"]);
    }
}

// ─── Follow desktop ─────────────────────────────────────────────────────────────

let checking = false;
let started = false;

/** Ask the server for the desktop's theme; animate to it when it changed since the last look. */
async function checkDesktop({ animate = true } = {}) {
    if (checking || store.state.me === null) {
        return;
    }

    checking = true;

    try {
        const { theme } = await api("theme");
        const before = store.state.desktopTheme;

        if ((theme?.stamp ?? null) === (before?.stamp ?? null)) {
            return;
        }

        localStorage.setItem(DESKTOP_CACHE, JSON.stringify(theme));

        const change = () => {
            store.set({ desktopTheme: theme });
            apply();
        };

        if (animate && before !== null && prefs().theme === "desktop") {
            transition(change);
        } else {
            change();
        }
    } catch {
        // Signed out, or an older server without the route: keep what we have.
    } finally {
        checking = false;
    }
}

const DESKTOP_EVERY_MS = 6000;

/** Start following the desktop's theme: now, whenever the page comes back, and every few seconds while it shows. */
export function startTheme() {
    apply();

    if (started) {
        return;
    }

    started = true;
    startLayouts(() => {
        store.set((state) => ({ appearance: inForce(), extensionsRev: state.extensionsRev + 1 }));
        apply();
    });
    reduceQuery.addEventListener?.("change", apply);
    lightQuery.addEventListener?.("change", apply);
    LIST_OVER.addEventListener("change", apply);
    onSafeModeEnd(apply);
    // The server's list of theme folders came or changed (a theme's new version, or one that went), or the owner's
    // default did; or the server said who this is, and so how their windows start.
    let list = store.state.themeList;
    const defaults = (state) =>
        JSON.stringify([ownerDefault(state), state.me?.id, state.me?.tilingOff]);
    let fallback = defaults(store.state);

    store.subscribe((state) => {
        if (state.me && unnamed !== undefined) {
            const { tiling, of } = unnamed;

            unnamed = undefined;

            if (state.me.id === of) {
                setPrefs({ tiling });
            }
        }

        const owners = JSON.stringify(ownerDefault(state));
        const next = defaults(state);

        if (state.server && localStorage.getItem(DEFAULT_CACHE) !== owners) {
            localStorage.setItem(DEFAULT_CACHE, owners);
        }

        if (next !== fallback) {
            fallback = next;
            store.set({ appearance: inForce() });
            apply();
        } else if (state.themeList !== list) {
            list = state.themeList;
            apply();
        }
    });
    const look = () =>
        document.visibilityState === "visible" && prefs().theme === "desktop" && checkDesktop();

    document.addEventListener("visibilitychange", look);
    addEventListener("focus", look);
    // A server without an Omarchy desktop answers null: no need to keep asking every few seconds.
    setInterval(() => store.state.desktopTheme !== null && look(), DESKTOP_EVERY_MS);
    // Once signed in: the route needs a person.
    const stop = store.subscribe((state) => {
        if (!state.me) {
            return;
        }

        stop();
        checkDesktop({ animate: false });
        reportIconsAs(state.me.role === "owner");
    });
}

/** Theme ids in the order the picker shows them: dark themes, then light ones. */
export function themeIds() {
    const ids = Object.keys(THEMES);

    return [
        ...ids.filter((id) => THEMES[id].colors.mode !== "light"),
        ...ids.filter((id) => THEMES[id].colors.mode === "light"),
    ];
}

export { THEMES };
