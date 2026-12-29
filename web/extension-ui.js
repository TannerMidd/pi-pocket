// Extensions' browser modules. An extension module can give the app one (`web.client` on the server): it loads here, in
// the tabs of the people it is for, and its default export gets `pocket`, the app's API for extensions. With it, it adds
// rail buttons, menu rows, launcher actions, pages in the conversation's place, sheets, panels beside the conversation,
// items in the status line, and how its own tools' calls show, calls its own routes, and hears its module's events.
// What it added goes when it reloads or is turned off; one that fails says why, and the app goes on without it. A tab
// opened with `?noext=1` loads none of them (safe mode), for as long as the tab stays open.
import { Component, Fragment, h, options } from "preact";
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useReducer,
    useRef,
    useState,
} from "preact/hooks";
import { useBack } from "./back.js";
import { parseActionKey, parseKeys, setBoxKeys } from "./box-keys.js";
import { describersChanged, setCallDescriber, setCallView } from "./calls.js";
import { jumpToEntry } from "./chat.js";
import { modulePresentationMode, setPresentationMode } from "./entry-presentation.js";
import { highlightLines } from "./highlight.js";
import { markdownChanged, setFences, setMath } from "./markdown-ext.js";
import { Confirm } from "./model-confirm.js";
import {
    checkContribution,
    checkPoint,
    checkService,
    contributionId,
    createPoints,
    dataOf,
    isPointName,
    keysOf,
    offer,
    onService,
    pointName,
    serviceOf,
    setPointRunner,
    toolCards,
    withdraw,
} from "./points.js";
import "./artifact-frame.js";
import "./session-service.js";
import { plainComposerItems, plainControls, plainLauncherItems } from "./work-recovery.js";
import "./work-service.js";
import {
    ADAPTERS,
    CHOICES,
    DEFAULTS,
    itemName,
    itemOrder,
    keyFits,
    TOOL_POINT,
} from "./shipped-points.js";
import { keyHint, reservedKey } from "./keys.js";
import {
    checkDock,
    dockAvailable,
    dockValue,
    launcherAction,
    panelPatch,
    panelTarget,
} from "./panel-dock.js";
import { setSurfaceComponents, surfaceComponentsChanged } from "./surface-registry.js";
import { leaveSafeMode, onSafeModeEnd, safeMode } from "./safe-mode.js";
import {
    api,
    canSteer,
    closePeople,
    closeSheet,
    drafts,
    insertIntoComposer,
    navigate,
    notify,
    onExtensionEvent,
    openSheet,
    panelsBeside,
    store,
    toSessions,
} from "./store.js";
import { askPipFrom, withTyped } from "./pip.js";
import "./pip-service.js";
import { HtmlPreview } from "./rich.js";
import { setSpeeches } from "./speech.js";
import { dictateInSession, setDictations } from "./voice.js";
import { arranged, fromExtensions, SLOTS, slotsChanged } from "./slots.js";
import { setCallSummary } from "./turns.js";
import { withRailPress } from "./assistant-hold.js";
import { setViewChoice, viewChoice } from "./view-choices.js";
import { renderView, setViewSource, VIEW_SLOTS, viewId } from "./views.js";
import {
    dragWidth,
    formatAgo,
    formatDuration,
    html,
    Icon,
    iconPath,
    Loader,
    Markdown,
    Marked,
    PlaceTile,
    railState,
    Sheet,
    Slide,
    Spinner,
    Switch,
    usePresence,
    useScrollMore,
    useSlide,
    writtenText,
} from "./ui.js";

/**
 * The version of `pocket`. It goes up only when something extensions use changes in a way that breaks them; additions
 * keep it. The server's `web.api` is the same number: 2 since 0.19.0 (`extension-web.ts`).
 */
export const POCKET_API = 2;
/** The oldest version that browser modules can still be written for: they load. */
const OLDEST_POCKET_API = 1;

/** What a browser module can add, each kept by its id. */
const KINDS = [
    "point",
    "contribution",
    "rail",
    "menu",
    "launcher",
    "page",
    "sheet",
    "panel",
    "status",
    "topbar",
    "place",
    "composerButton",
    "replyAction",
    "sessionChips",
    "sessionAction",
    "sessionFilter",
    "sessionSearch",
    "composerKey",
    "dictation",
    "speech",
    "fence",
    "mathInline",
    "surfaceComponent",
    "fileViewer",
    "mention",
];
const MARKDOWN_KINDS = new Set(["fence", "mathInline"]);
/** A surface component's type: `x.<module>.<Name>`. */
const SURFACE_TYPE = /^x\.[a-z0-9-]{1,40}\.[A-Za-z][A-Za-z0-9]{0,39}$/;
/** A file's extension, as a file viewer names it: without the dot. */
const FILE_EXTENSION = /^[a-z0-9][a-z0-9_+-]{0,23}$/i;
const FENCE_LANG = /^[\w+#.-]{1,24}$/;
/** The groups of the menu that take a module's rows, each with where a person finds it. */
const MENU_GROUPS = {
    app: { where: "Menu", exact: "the menu" },
    session: { where: "Session menu", exact: "the session menu" },
    agent: { where: "Session menu → Agent", exact: "the session menu" },
    automation: { where: "Session menu → Automation", exact: "the session menu" },
    activity: { where: "Activity", exact: "Activity" },
};
/** The most pins that 1 rail item gives at once. */
const PINS_MAX = 40;
/** What a rail button, menu row, launcher action, or status item can open: one of the module's own. */
const OPENS = ["page", "sheet", "panel"];
/** The event core sends a module's tabs when the owner changes its settings (`app.setExtensionSettings`). */
const SETTINGS_EVENT = "pocket:settings";
/** The most text `pocket.insertText` puts into the message box at once, and `pocket.pip.ask` gives PiP. */
const INSERT_MAX = 100_000;
/** The most of a message's text `pocket.messages` gives, and the most messages in a page. */
const MESSAGE_TEXT = 1000;
const MESSAGES_MAX = 200;
/** A status item's tones, as the line's own items show them. */
const TONES = new Set(["warn", "error", "muted"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const isId = (value) => typeof value === "string" && ID.test(value);
const LEVELS = new Set(["info", "warning", "error"]);

/**
 * Each browser module this tab loads, by module name: its address and title, whether it is `loading`, `ready`, or
 * `failed` (and why), what it added, its cleanups, the events it listens to, and its `pocket`. One that failed stays,
 * for the Extensions sheet, but adds nothing more (`dead`).
 */
const modules = new Map();

/** The modules' names in the order the server lists them: what they add shows in that order. */
let order = [];

const liveRecord = (record) =>
    record !== undefined && !record.gone && !record.dead && modules.get(record.module) === record;

/** A module that runs here: what it adds to points counts once it is set up whole. */
const readyRecord = (module) => {
    const record = modules.get(module);

    return liveRecord(record) && record.status === "ready" ? record : undefined;
};

/** What a module gives a point: what it contributed, and what an older member of `pocket` adds there (`ADAPTERS`). */
function contributions(record, name) {
    const own = [...record.adds.contribution.values()].filter((spec) => spec.point === name);

    return name === ADAPTERS.fileViewer
        ? [...own, ...Array.from(record.adds.fileViewer.values(), viewerContribution)]
        : own;
}

/** Each `pocket.fileViewer` as a contribution, one object for each version of it. */
const viewerContributions = new WeakMap();

function viewerContribution(spec) {
    if (!viewerContributions.has(spec)) {
        viewerContributions.set(spec, {
            id: spec.id,
            title: spec.title,
            point: ADAPTERS.fileViewer,
            key: spec.extensions.map((each) => each.toLowerCase()),
            data: { reads: spec.reads },
            component: spec.component,
        });
    }

    return viewerContributions.get(spec);
}

/** Whether this version of a contribution is still what its module gives. */
const contributed = (record, spec) =>
    readyRecord(record.module) === record && contributions(record, spec.point).includes(spec);

const points = createPoints({
    record: readyRecord,
    records: () => order.map(readyRecord).filter(Boolean),
    added: contributions,
    // Points are read while the app draws: say it after.
    rejected: (record, spec, error) =>
        queueMicrotask(() => {
            console.error(`${record.title}: ${spec.point} refused ${spec.id}`, error);
            report(record, "registration", error, "contribute");
            noticeFrom(
                record,
                "error",
                `${record.title}: ${spec.title} does not fit ${spec.point}: ${reason(error)}`,
            );
        }),
});

/** One registry walk for all the visible steps, invalidated immediately on a change, even before the next frame. */
const drawingEntries = new Map();

function drawingsOf(name) {
    if (!drawingEntries.has(name)) {
        drawingEntries.set(
            name,
            points.entries(name).filter(({ spec }) => spec.component),
        );
    }

    return drawingEntries.get(name);
}

function markdownSpecOf(kind, matches = () => true) {
    for (const module of order) {
        const record = modules.get(module);

        if (!liveRecord(record)) {
            continue;
        }

        for (const spec of record.adds[kind].values()) {
            if (matches(spec)) {
                return spec;
            }
        }
    }

    return undefined;
}

setSurfaceComponents((type) => {
    for (const module of order) {
        const record = modules.get(module);

        // A type is its own module's: another module's registration of it is never drawn.
        if (
            liveRecord(record) &&
            type.startsWith(`x.${module}.`) &&
            record.adds.surfaceComponent.has(type)
        ) {
            return record.adds.surfaceComponent.get(type);
        }
    }

    return undefined;
});

setFences((lang) => {
    const spec = markdownSpecOf("fence", (each) =>
        each.langs.some((one) => one.toLowerCase() === lang),
    );

    return spec === undefined ? undefined : { ...spec, component: framedFence(spec) };
});
setMath(() => markdownSpecOf("mathInline"));

// ─── Drawing again, within bounds ────────────────────────────────────────────

/**
 * How often a module may make the app draw again. What it adds, changes, or removes draws at the next frame, once for
 * every change since: whatever it does, its changes cost the app no more than a redraw a frame, as an animation does.
 * What could hold the page is a loop that never lets a task through; and pages and sheets, which show at once. Past
 * these bounds, the module stops, as one that failed to load does:
 *
 * - Calls to `pocket`'s methods (all but `h`, `html`, the hooks, and the components) with no task between them (a loop
 *   of microtasks, which holds the page): more than 1000, over more than a second. Its calls then throw until the next
 *   task, so that such a loop ends.
 * - Pages and sheets opened or closed: more than 300 within any second; or, with no task between them, more than 1000,
 *   or 5 or more over more than a second.
 */
const HELD_CALLS = 1000;
const HELD_MS = 1000;
const OPENS_PER_SECOND = 300;
const HELD_OPENS = 1000;
const SLOW_OPENS = 5;
/** And how many notices a module may show, across its versions: past these, the rest are dropped. */
const NOTICES = 5;
const NOTICES_MS = 5000;
/** When a hidden tab draws no frames: its redraws wait this long at most (and longer, as such tabs' timers do). */
const FRAME_FALLBACK_MS = 100;

/**
 * The page's tasks, counted by a message that gets through only between them: a loop that holds the page lets none
 * through. A message rather than a timer: a hidden tab's timers wait up to a minute.
 */
let turn = 0;
let posted = false;
const tasks = new MessageChannel();

tasks.port1.onmessage = () => {
    posted = false;
    turn++;
};

function nextTurn() {
    if (!posted) {
        posted = true;
        tasks.port2.postMessage(null);
    }
}

/**
 * What a module spent lately: its calls in this task and since when (`tick`), and the pages and sheets it opened or
 * closed, within the last second and in this task (`chargeOpen`).
 */
const spending = () => ({
    calls: 0,
    callsTurn: -1,
    callsSince: 0,
    held: -1,
    opens: [],
    turn: -1,
    inTurn: 0,
    turnSince: 0,
});

/**
 * Count a call a module makes to `pocket`. Past the bound with no task between them (a loop of microtasks holds the
 * page), the module stops, and its calls throw until the next task, so that the loop making them ends. Any version
 * counts, even one that went: its calls do nothing, but its loop would hold the page all the same.
 */
function tick(record) {
    const spent = record.spent;
    const now = performance.now();
    const stopped = () =>
        new Error(`${record.title} was stopped in this browser: it redraws without end`);

    if (spent.held === turn) {
        throw stopped();
    }

    if (spent.callsTurn !== turn) {
        spent.callsTurn = turn;
        spent.calls = 0;
        spent.callsSince = now;
        nextTurn();
    }

    spent.calls++;

    if (spent.calls > HELD_CALLS && now - spent.callsSince > HELD_MS) {
        spent.held = turn;

        if (liveRecord(record)) {
            fail(record, new Error("it redraws without end"), "was stopped", "stopped");
        }

        throw stopped();
    }
}

/** Count a page or sheet a module opened or closed; false, once that stopped the module for going past its bounds. */
function chargeOpen(record) {
    const now = performance.now();
    const spent = record.spent;

    spent.opens.push(now);

    while (now - spent.opens[0] >= 1000) {
        spent.opens.shift();
    }

    if (spent.turn !== turn) {
        spent.turn = turn;
        spent.inTurn = 0;
        spent.turnSince = now;
    }

    spent.inTurn++;
    nextTurn();

    if (
        spent.opens.length > OPENS_PER_SECOND ||
        spent.inTurn > HELD_OPENS ||
        (spent.inTurn >= SLOW_OPENS && now - spent.turnSince > HELD_MS)
    ) {
        fail(record, new Error("it redraws without end"), "was stopped", "stopped");

        return false;
    }

    return true;
}

/** Whether a redraw is due at the next frame, for every change made until then. */
let due = false;

/**
 * Draw what extensions add again at the next frame: every change until then goes in the same redraw. The slots' orders
 * (`slots.js`) are worked out again at once, for a draw that comes before then.
 */
function redraw() {
    drawingEntries.clear();
    slotsChanged();

    if (due) {
        return;
    }

    due = true;

    // A hidden tab draws no frames: a timer then, whichever comes first.
    const frame = requestAnimationFrame(() => {
        clearTimeout(timer);
        flush();
    });
    const timer = setTimeout(() => {
        cancelAnimationFrame(frame);
        flush();
    }, FRAME_FALLBACK_MS);
}

function flush() {
    if (!due) {
        return;
    }

    due = false;
    store.set((state) => ({ extensionsRev: state.extensionsRev + 1 }));
}

/** Each module's recent notices, by name, so that a new version does not start afresh: `{ times, droppedAt }`. */
const noticeBudgets = new Map();

/**
 * A notice from a module, as many as its bound lets through; the rest are dropped, with a word in the console. None from
 * a version that went or failed (an action of it that fails late): it would use up the next version's.
 */
function noticeFrom(record, level, message, action) {
    if (!runs(record)) {
        return;
    }

    const now = performance.now();
    const budget = noticeBudgets.get(record.module) ?? { times: [], droppedAt: -Infinity };

    budget.times = budget.times.filter((at) => now - at < NOTICES_MS);
    noticeBudgets.set(record.module, budget);

    if (budget.times.length >= NOTICES) {
        // Once a burst: a drop soon after another is the same one.
        if (now - budget.droppedAt >= NOTICES_MS) {
            console.warn(`${record.title}: too many notices; dropping the rest for a few seconds`);
        }

        budget.droppedAt = now;

        return;
    }

    budget.times.push(now);
    notify(level, message, action);
}

/** What was thrown, as text for a notice or an error box: an Error's message, a string, or a word that it gave none. */
function reason(error) {
    let text = "";

    try {
        if (error instanceof Error) {
            text = error.message || error.name;
        } else if (typeof error?.message === "string") {
            text = error.message;
        } else if (error !== undefined && error !== null) {
            text = String(error);
        }
    } catch {
        text = "";
    }

    return text.trim() === "" ? "it gave no reason" : text;
}

/** Run a cleanup; one that fails says so in the console, and the rest still run. */
function cleanUp(record, dispose) {
    try {
        dispose();
    } catch (error) {
        console.error(`${record.title}: a cleanup failed`, error);
    }
}

// ─── Safe mode ───────────────────────────────────────────────────────────────

/** Safe mode was told once in this page: a reconnect does not tell it again. */
let safeTold = false;

export { leaveSafeMode, safeMode };

// Leaving safe mode loads the browser modules again.
onSafeModeEnd(() => follow(store.state));

// ─── Loading ─────────────────────────────────────────────────────────────────

/** The list the tab loaded last, as a key: the server sends hello again for many reasons. */
let loadedKey = null;

/** Load what the server lists now, when it changed. */
function follow(state) {
    const listed = state.me ? state.server?.ui : [];
    const list = Array.isArray(listed) ? listed : [];
    // Signed in or not counts too: safe mode says so once someone is.
    const key = [
        safeMode() ? "safe" : "",
        state.me ? "in" : "",
        ...list.map(
            (each) =>
                `${each.module}@${each.url}@${Array.isArray(each.tools) ? each.tools.join(",") : ""}`,
        ),
    ].join("\n");

    if (key === loadedKey) {
        return;
    }

    loadedKey = key;
    // Not inside the store's own round of listeners: loading changes the store too. Only a list the server sent says
    // which modules went: before it comes, a panel kept from before a reload waits for its module.
    const known = Boolean(state.me) && Array.isArray(listed);

    queueMicrotask(() => sync(list, known));
}

store.subscribe(follow);

/** Who hears which modules went: `sheets.js`, which takes their sheets out of the ones back goes through. */
const goneListeners = new Set();

/** Hear when modules go: `listener(gone)`, where `gone(module)` says whether that module went. */
export function onExtensionsGone(listener) {
    goneListeners.add(listener);

    return () => goneListeners.delete(listener);
}

/** New versions on their way, by module: the address of each. */
const coming = new Map();

/** The version that runs stays until the new one is here: the module can draw the screen that a person looks at. */
function replace(entry) {
    const { module, url } = entry;

    if (coming.get(module) === url) {
        return;
    }

    coming.set(module, url);

    const swap = () => {
        // Another version came since, or the module went.
        if (coming.get(module) !== url) {
            return;
        }

        coming.delete(module);

        const record = modules.get(module);

        if (record) {
            unload(record);
        }

        void load(entry);
    };

    // One that does not import says so as it loads.
    import(url).then(swap, swap);
}

/** Load what the server lists, and unload what it no longer does or lists at a new address (a new version). */
function sync(list, known = true) {
    const nextOrder = list.map((each) => each.module);
    const orderChanged =
        order.length !== nextOrder.length ||
        order.some((module, index) => module !== nextOrder[index]);

    order = nextOrder;

    if (orderChanged) {
        markdownChanged();
        chipsRev++;
        wordsRev++;
    }

    const wanted = new Map(safeMode() ? [] : list.map((each) => [each.module, each]));

    for (const [module, url] of coming) {
        if (wanted.get(module)?.url !== url) {
            coming.delete(module);
        }
    }

    for (const record of [...modules.values()]) {
        const entry = wanted.get(record.module);
        const tools = Array.isArray(entry?.tools) ? entry.tools : null;
        // A module reloaded on the server may install other tools, with the same browser module.
        const retooled = tools !== null && String(tools) !== String(record.tools);

        // One that failed (describing a tool its server module did not have yet, say) gets another go.
        if (entry && entry.url !== record.url && record.status === "ready") {
            replace(entry);
        } else if (entry?.url !== record.url || (retooled && record.dead)) {
            unload(record);
        } else if (retooled) {
            record.tools = tools;
            describersChanged();
        }
    }

    for (const entry of wanted.values()) {
        if (!modules.has(entry.module)) {
            void load(entry);
        }
    }

    // A page or sheet of a module that went closes, and back does not bring back the sheets it had under the one open.
    // One of a module coming back in a new version waits for it.
    const { page, sheet } = store.state;
    const gone = (module) => !wanted.has(module);

    if (page && gone(page.module)) {
        closePage();
    }

    if (sheet?.type === "ext" && gone(sheet.module)) {
        closeSheet();
    }

    if (known && store.state.extPanel && gone(store.state.extPanel.module)) {
        closeExtPanel();
    }

    for (const listener of goneListeners) {
        listener(gone);
    }

    // A module the server no longer lists has no notices to count.
    for (const module of noticeBudgets.keys()) {
        if (!order.includes(module)) {
            noticeBudgets.delete(module);
        }
    }

    if (safeMode() && !safeTold && store.state.me) {
        safeTold = true;
        notify(
            "warning",
            "Extensions' browser parts are off in this tab, and so is the theme. Open Extensions to turn them back on.",
            () => openSheet({ type: "extensions", tab: "installed" }),
        );
    }

    redraw();
}

// ─── What the agent that writes a drop-in hears ──────────────────────────────

/** Where a tab keeps the version of a module that failed in it, so that it can say when that one works after a reload. */
const failedKey = (module) => `pocket.failed:${module}`;
/** The last report: they go one after another, so that none overtakes another. */
let reporting = Promise.resolve();
const ERRORS = [TypeError, ReferenceError, SyntaxError, RangeError];

/**
 * The first frame of an error that is in the module's own files, by its path there and its line. Frames only: what comes
 * before them is the error's message, which can say anything.
 */
function placeOf(record, error) {
    try {
        const base = new URL(".", new URL(record.url, location.href));
        const head = String(error);
        const stack = String(error.stack);
        const frames = stack.startsWith(head) ? stack.slice(head.length) : stack;

        for (const frame of frames.split("\n")) {
            // Chromium's `at name (address:line:column)`, and `name@address:line:column` of the others.
            const found = /^(?:\s*at (?:.*\()?|[^@]*@)(https?:[^\s()]+):(\d+):\d+\)?$/.exec(frame);
            const at = found && new URL(found[1]);

            if (at?.origin === base.origin && at.pathname.startsWith(base.pathname)) {
                return {
                    file: decodeURIComponent(at.pathname.slice(base.pathname.length)),
                    line: Number(found[2]),
                };
            }
        }
    } catch {
        // Not an error, or one with no such place.
    }

    return {};
}

/**
 * Tell the server how one of the owner's drop-ins did in this tab: `loaded`, or a problem by the name it has there
 * (`dropin-status.ts`), which goes into `.status.json` for the agent that writes the drop-in. Never what the module threw:
 * that can quote what a person wrote.
 */
function report(record, problem, error, part) {
    // A version that was replaced has nothing more to say.
    if (!record.reports || record.gone) {
        return;
    }

    const { module, url } = record;
    const key = failedKey(module);
    let recovered = false;

    try {
        if (problem === "loaded") {
            recovered = sessionStorage.getItem(key) === url;
            sessionStorage.removeItem(key);
        } else {
            sessionStorage.setItem(key, url);
        }
    } catch {
        // No storage: a failure then stays until the module's next version.
    }

    const kind = ERRORS.find((each) => error instanceof each)?.name;
    const body = { url, problem, part, error: kind, ...placeOf(record, error), recovered };
    const said = JSON.stringify(body);

    if (record.reported.has(said)) {
        return;
    }

    record.reported.add(said);
    reporting = reporting
        .then(() => api(`extensions/${encodeURIComponent(`${module}.ts`)}/browser`, body))
        .catch(() => {});
}

/** Run a registration, keeping which member of `pocket` refused it, for a module that fails to load by it. */
function registering(record, member, run) {
    try {
        return run();
    } catch (error) {
        record.refused = { member, error };

        throw error;
    }
}

async function load(entry) {
    const record = {
        module: entry.module,
        title: entry.title,
        url: entry.url,
        status: "loading",
        error: null,
        adds: Object.fromEntries(KINDS.map((kind) => [kind, new Map()])),
        // What it arranged in each slot (`pocket.arrange`), by slot.
        arrangements: new Map(),
        // How its own tools' calls show (`pocket.toolCall`), by tool.
        calls: new Map(),
        // The tools its module installs, whose calls it may describe; none known from a server before that list.
        tools: Array.isArray(entry.tools) ? entry.tools : null,
        // It comes with Pi Pocket, so the product's own choices can name it (`shipped-points.js`).
        shipped: entry.shipped === true,
        disposers: [],
        listeners: new Set(),
        // What it offers other modules (`pocket.provide`), from when it is ready.
        service: undefined,
        // The owner's own drop-in: the server hears how it does here (`report`).
        reports: entry.reports === true,
        reported: new Set(),
        // The last registration that `pocket` refused, while it loads.
        refused: null,
        // Replaced or turned off.
        gone: false,
        // Failed, or stopped: what it set up went, and what it tries later (a timer) does nothing.
        dead: false,
        // How it failed, for its page and sheets: "failed to load", or "was stopped".
        how: null,
        // Its calls in this task, and the pages and sheets it opened and closed lately (`tick`, `chargeOpen`).
        spent: spending(),
    };

    record.pocket = pocketFor(record);
    modules.set(entry.module, record);
    redraw();

    // How far it came, in the words of a report.
    let step = "import";

    try {
        const loaded = await import(entry.url);

        if (record.gone) {
            return;
        }

        step = "api";

        const needs = loaded.pocketApi;

        if (
            needs !== undefined &&
            !(
                typeof needs === "number" &&
                Number.isInteger(needs) &&
                needs >= OLDEST_POCKET_API &&
                needs <= POCKET_API
            )
        ) {
            throw new Error(
                typeof needs === "number" && needs < OLDEST_POCKET_API
                    ? `it was written for version ${needs} of the app's extension API, and this app loads ${OLDEST_POCKET_API} to ${POCKET_API}`
                    : `it needs version ${needs} of the app's extension API, and this app has ${POCKET_API}`,
            );
        }

        step = "default-export";

        if (typeof loaded.default !== "function") {
            throw new Error("it has no default export function");
        }

        step = "setup";

        const dispose = await loaded.default(record.pocket);

        if (typeof dispose === "function") {
            record.disposers.push(dispose);
        }

        // Replaced or turned off while it started, or stopped already: what it set up goes.
        if (record.gone || record.dead) {
            teardown(record);

            return;
        }

        record.status = "ready";
        report(record, "loaded");

        if (record.service !== undefined) {
            offer(record, record.service);
        }
    } catch (error) {
        if (!record.gone && !record.dead) {
            fail(record, error, "failed to load", step);
        }

        return;
    }

    redraw();
}

/**
 * A module failed, while it loaded or later (`how`): what it added goes, its cleanups run, what it tries next does
 * nothing, and a notice, its page or sheet, and the Extensions sheet say why. `problem` is its name in a report.
 */
function fail(record, error, how, problem) {
    const refused = problem === "setup" && record.refused?.error === error && record.refused;

    report(record, refused ? "registration" : problem, error, refused ? refused.member : undefined);
    record.dead = true;
    teardown(record);
    record.status = "failed";
    record.error = reason(error);
    record.how = how;
    console.error(`${record.title}'s browser module ${how}`, error);
    notify("error", `${record.title} ${how} in this browser: ${record.error}`);
    redraw();
}

function unload(record) {
    record.gone = true;
    modules.delete(record.module);
    teardown(record);
}

/** Take away what a browser module added, and run its cleanups, last first. */
function teardown(record) {
    const hadMarkdown = record.adds.fence.size > 0 || record.adds.mathInline.size > 0;
    const hadSurfaces = record.adds.surfaceComponent.size > 0;
    const hadChips = record.adds.sessionChips.size > 0;
    const hadWords = record.adds.sessionSearch.size > 0;

    for (const kind of KINDS) {
        record.adds[kind].clear();
    }

    if (hadMarkdown) {
        markdownChanged();
    }

    if (hadSurfaces) {
        surfaceComponentsChanged();
    }

    if (hadChips) {
        chipsRev++;
    }

    if (hadWords) {
        wordsRev++;
    }

    record.arrangements.clear();
    drawingEntries.clear();
    slotsChanged();

    if (record.calls.size > 0) {
        record.calls.clear();
        describersChanged();
    }

    record.listeners.clear();

    for (const dispose of record.disposers.splice(0).reverse()) {
        cleanUp(record, dispose);
    }

    withdraw(record);
}

// Events from the server: to the listeners of the module that sent them.
onExtensionEvent(({ module, event, data }) => {
    const record = modules.get(module);

    for (const listener of [...(record?.listeners ?? [])]) {
        if (listener.event !== event) {
            continue;
        }

        try {
            listener.run(data);
        } catch (error) {
            console.error(`${record.title}: a listener for ${event} failed`, error);
        }
    }
});

// ─── pocket: the app's API for a browser module ──────────────────────────────

/** A copy of what a module gives to add, once it holds: read once, so what is checked is what is kept. */
function specOf(kind, spec, module) {
    if (typeof spec !== "object" || spec === null) {
        throw new Error(`pocket.${kind}: give it an object`);
    }

    const copy = { ...spec };

    check(kind, copy, module);
    checkDock(kind, copy);

    return copy;
}

/** What each kind needs besides its `id`, and the one thing it does when used, if it is used. */
function check(kind, spec, module) {
    const name = `pocket.${{ point: "definePoint", contribution: "contribute" }[kind] ?? kind}`;

    if (!isId(spec.id)) {
        throw new Error(`${name}: an id is up to 64 letters, digits, and . _ : -`);
    }

    if (kind === "fence") {
        if (
            !Array.isArray(spec.langs) ||
            spec.langs.length === 0 ||
            !spec.langs.every((lang) => typeof lang === "string" && FENCE_LANG.test(lang))
        ) {
            throw new Error(
                `${name} ${spec.id}: langs is a non-empty list of code fence languages`,
            );
        }

        if (typeof spec.component !== "function") {
            throw new Error(`${name} ${spec.id}: give it a component to show`);
        }

        return;
    }

    if (kind === "surfaceComponent") {
        if (typeof spec.type !== "string" || !SURFACE_TYPE.test(spec.type)) {
            throw new Error(`${name}: type is x.<module>.<Name>, as the server registered it`);
        }

        if (!spec.type.startsWith(`x.${module}.`)) {
            throw new Error(`${name}: type is x.${module}.<Name>: this module's name, then a name`);
        }

        if (typeof spec.render !== "function") {
            throw new Error(`${name} ${spec.id}: give it a render function`);
        }

        return;
    }

    if (kind === "mathInline") {
        if (typeof spec.mount !== "function") {
            throw new Error(`${name} ${spec.id}: give it a mount function`);
        }

        return;
    }

    // Chips on session rows and words for the session search are only a function the session list calls.
    const reads = { sessionChips: "chips", sessionSearch: "words" }[kind];

    if (reads !== undefined) {
        if (typeof spec[reads] !== "function") {
            throw new Error(`${name} ${spec.id}: give it a ${reads} function`);
        }

        return;
    }

    const text = (field) => {
        if (typeof spec[field] !== "string" || spec[field].trim() === "") {
            throw new Error(`${name} ${spec.id}: give it a ${field}`);
        }
    };

    if (kind === "point") {
        checkPoint(spec);

        return;
    }

    if (kind === "contribution") {
        if (Object.hasOwn(VIEW_SLOTS, spec.point)) {
            text("title");

            if (typeof spec.component !== "function") {
                throw new Error(
                    `${name} ${spec.id}: give it a Preact component, not a rendered node`,
                );
            }
        } else if (!isPointName(spec.point)) {
            throw new Error(
                `${name} ${spec.id}: choose a point: <module>.<id>, or one of the app's: ${Object.keys(VIEW_SLOTS).join(", ")}`,
            );
        }

        checkContribution(spec);

        return;
    }

    if (kind === "fileViewer") {
        text("title");

        if (
            !Array.isArray(spec.extensions) ||
            spec.extensions.length === 0 ||
            spec.extensions.length > 32 ||
            !spec.extensions.every((each) => typeof each === "string" && FILE_EXTENSION.test(each))
        ) {
            throw new Error(
                `${name} ${spec.id}: extensions is a list of 1 to 32 file extensions with no dot, such as "csv"`,
            );
        }

        if (!["text", "bytes"].includes(spec.reads)) {
            throw new Error(`${name} ${spec.id}: reads is "text" or "bytes"`);
        }

        if (typeof spec.component !== "function") {
            throw new Error(`${name} ${spec.id}: give it a component to show`);
        }

        return;
    }

    if (kind === "mention") {
        text("title");

        for (const field of ["icon", "iconPath"]) {
            if (spec[field] !== undefined && typeof spec[field] !== "string") {
                throw new Error(`${name} ${spec.id}: ${field} is text`);
            }
        }

        if (typeof spec.search !== "function") {
            throw new Error(`${name} ${spec.id}: give it a search function`);
        }

        return;
    }

    // A recognizer for the mic: a label for its tooltip, and a function that makes one recognizer per dictation.
    if (kind === "dictation") {
        text("label");

        if (typeof spec.recognition !== "function") {
            throw new Error(
                `${name} ${spec.id}: give it a recognition function, which makes a recognizer`,
            );
        }

        return;
    }

    // Speech output for Assistant mode: a label, `speak(text, { signal, onlevel })`, and an optional `prepare(text)` hint.
    if (kind === "speech") {
        text("label");

        if (typeof spec.speak !== "function") {
            throw new Error(`${name} ${spec.id}: give it a speak function`);
        }

        if (spec.prepare !== undefined && typeof spec.prepare !== "function") {
            throw new Error(`${name} ${spec.id}: prepare must be a function`);
        }

        if (spec.unlock !== undefined && typeof spec.unlock !== "function") {
            throw new Error(`${name} ${spec.id}: unlock must be a function`);
        }

        return;
    }

    // A key in the message boxes: only a run, which gets the box.
    if (kind === "composerKey") {
        text("label");

        if (parseKeys(spec.keys) === null) {
            throw new Error(
                `${name} ${spec.id}: keys is a key such as "Ctrl+W" or "Alt+Backspace", or a list of up to 8`,
            );
        }

        if (typeof spec.run !== "function") {
            throw new Error(`${name} ${spec.id}: give it a run function, which gets the box`);
        }

        return;
    }

    if (
        [
            "rail",
            "page",
            "sheet",
            "panel",
            "topbar",
            "place",
            "composerButton",
            "sessionFilter",
        ].includes(kind)
    ) {
        text("title");
    } else if (kind === "status") {
        text("text");
    } else {
        text("label");
    }

    // What the app's own screens draw must be what they expect: a wrong type would fail where no boundary catches it.
    for (const field of [
        "hint",
        "detail",
        "icon",
        "iconPath",
        "short",
        "before",
        "after",
        ...(kind === "status" ? ["title", "label"] : []),
    ]) {
        if (spec[field] !== undefined && typeof spec[field] !== "string") {
            throw new Error(`${name} ${spec.id}: ${field} is text`);
        }
    }

    if (
        spec.badge !== undefined &&
        spec.badge !== null &&
        spec.badge !== false &&
        typeof spec.badge !== "string" &&
        typeof spec.badge !== "number"
    ) {
        throw new Error(`${name} ${spec.id}: a badge is a number or short text`);
    }

    if (
        spec.keywords !== undefined &&
        !(Array.isArray(spec.keywords) && spec.keywords.every((each) => typeof each === "string"))
    ) {
        throw new Error(`${name} ${spec.id}: keywords are a list of words`);
    }

    if (kind === "launcher" && spec.keys !== undefined && parseActionKey(spec.keys) === null) {
        throw new Error(
            `${name} ${spec.id}: keys is one key with Ctrl, Alt, or Cmd, or a function key, that the app does not keep, such as "Alt+Shift+D"`,
        );
    }

    if (kind === "menu" && spec.group !== undefined && !Object.hasOwn(MENU_GROUPS, spec.group)) {
        const names = Object.keys(MENU_GROUPS).map((group) => `"${group}"`);

        throw new Error(
            `${name} ${spec.id}: group is ${names.slice(0, -1).join(", ")} or ${names.at(-1)}`,
        );
    }

    if (spec.before !== undefined && spec.after !== undefined) {
        throw new Error(`${name} ${spec.id}: give before or after, not both`);
    }

    if (spec.tone !== undefined && !TONES.has(spec.tone)) {
        throw new Error(`${name} ${spec.id}: tone is "warn", "error", or "muted"`);
    }

    // A page can keep Esc and sideways swipes for itself; a sheet can be wide or act as the module's settings view; a panel can be wide.
    const flags =
        { page: ["escape", "swipe"], sheet: ["wide", "settings"], panel: ["wide"] }[kind] ?? [];

    for (const field of flags) {
        if (spec[field] !== undefined && typeof spec[field] !== "boolean") {
            throw new Error(`${name} ${spec.id}: ${field} is true or false`);
        }
    }

    if (kind === "page" || kind === "sheet" || kind === "panel") {
        if (typeof spec.component !== "function") {
            throw new Error(`${name} ${spec.id}: give it a component to show`);
        }

        return;
    }

    const does = [...OPENS, "run"].filter((field) => spec[field] !== undefined);

    // A status item may only show, and each pin of a rail item with `pins` does its own thing; the others do one.
    const only = kind === "status" || (kind === "rail" && spec.pins !== undefined);

    if (
        does.length > (spec.pins === undefined ? 1 : 0) ||
        (does.length === 0 && !only) ||
        (spec.run !== undefined && typeof spec.run !== "function")
    ) {
        throw new Error(
            `${name} ${spec.id}: say what it does: page, sheet, panel, or a run function`,
        );
    }

    // An action under an answer gets the answer: its run as an argument, its sheet as `reply`.
    if (kind === "replyAction" && spec.run === undefined && spec.sheet === undefined) {
        throw new Error(`${name} ${spec.id}: it does run or sheet, which get the answer`);
    }

    // An action on sessions gets their ids: its run as an argument, its sheet as `sessions`.
    if (kind === "sessionAction" && spec.run === undefined && spec.sheet === undefined) {
        throw new Error(`${name} ${spec.id}: it does run or sheet, which get the sessions`);
    }

    if (
        kind === "sessionAction" &&
        spec.access !== undefined &&
        !["steer", "view"].includes(spec.access)
    ) {
        throw new Error(`${name} ${spec.id}: access is "steer" or "view"`);
    }

    if (kind === "sessionAction" && spec.row !== undefined && typeof spec.row !== "boolean") {
        throw new Error(`${name} ${spec.id}: row is true or false`);
    }

    if (
        kind === "sessionFilter" &&
        spec.started !== undefined &&
        typeof spec.started !== "function"
    ) {
        throw new Error(`${name} ${spec.id}: started is a function`);
    }

    if (
        kind === "sessionFilter" &&
        spec.match !== undefined &&
        spec.match !== null &&
        typeof spec.match !== "function"
    ) {
        throw new Error(`${name} ${spec.id}: match is a function, or null while the filter is off`);
    }

    for (const field of OPENS) {
        if (spec[field] !== undefined && !isId(spec[field])) {
            throw new Error(`${name} ${spec.id}: ${field} is the id of one of its ${field}s`);
        }
    }
}

/** Two specs that would show the same: the same fields, each the very same value (missing and undefined match). */
function sameSpec(a, b) {
    if (a === undefined || b === undefined) {
        return false;
    }

    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);

    return [...keys].every((key) => Object.is(a[key], b[key]));
}

/**
 * A route's path under the module's own address (`/api/x/<module>/`): no `.` or `..` parts, no address of its own (a
 * leading `//`, or a scheme such as `https:`), so a call never reaches anything else.
 */
function routeOf(module, path) {
    const given = String(path);
    const refuse = (why) => new Error(`pocket.api: ${JSON.stringify(given)} ${why}`);

    if (/^[\\/]{2}/.test(given) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(given)) {
        throw refuse('is not one of its routes: give a path such as "status"');
    }

    const relative = given.replace(/^[\\/]/, "");
    const parts = relative.split(/[?#]/, 1)[0].split(/[\\/]/);

    if (parts.some((part) => /^(\.|%2e){1,2}$/i.test(part))) {
        throw refuse("has a . or .. part: give the route's own path");
    }

    const prefix = `/api/x/${module}/`;
    const url = new URL(`${prefix}${relative}`, location.origin);

    if (url.origin !== location.origin || !url.pathname.startsWith(prefix)) {
        throw refuse("leads out of the module's routes");
    }

    return `x/${module}/${relative}`;
}

/** Portable pieces draw with this page's own controls. Only a button takes a handler. */
const portable = (tag, base) => (props) =>
    h(
        tag,
        {
            class: props.class ? `${base} ${props.class}` : base,
            title: props.title,
            style: props.style,
            role: props.role,
            "aria-label": props["aria-label"],
            "aria-hidden": props["aria-hidden"],
            "aria-expanded": props["aria-expanded"],
            "aria-pressed": props["aria-pressed"],
            "aria-current": props["aria-current"],
            ...(tag === "button" && {
                type: "button",
                disabled: props.disabled,
                onClick: props.onClick,
            }),
        },
        tag === "hr" ? null : props.children,
    );

const ui = Object.freeze({
    Row: portable("div", "portable-row"),
    Column: portable("div", "portable-column"),
    Text: portable("span", "portable-text"),
    Button: portable("button", "button portable-button"),
    Icon,
    Divider: portable("hr", "portable-divider"),
    Spacer: portable("span", "portable-spacer"),
    Scroll: portable("div", "portable-scroll"),
});

function pocketFor(record) {
    const live = () => liveRecord(record);

    // A page or sheet opened or closed shows at once: it counts toward bounds of its own.
    const change = () => live() && chargeOpen(record);

    /** Add something, or replace what has its id; what comes back changes or removes it. */
    const add = (kind, spec, member = kind) =>
        registering(record, member, () => addNow(kind, spec));

    const addNow = (kind, spec) => {
        tick(record);

        let current = specOf(kind, spec, record.module);
        // A panel's top bar button has the panel's id: a top bar button of the same id would be a second item of it.
        // It has a tile of the same name too.
        const sharing = { panel: ["topbar", "place"], topbar: ["panel"], place: ["panel"] }[kind];
        const taken = sharing?.find((other) => record.adds[other].has(current.id));

        if (taken !== undefined) {
            throw new Error(
                [kind, taken].includes("place")
                    ? `pocket.${kind} ${current.id}: a panel has a tile among the places already: give another id`
                    : `pocket.${kind} ${current.id}: a panel and a top bar button share their ids in the top bar: give another`,
            );
        }

        if (live()) {
            const before = record.adds[kind].get(current.id);

            if (kind === "contribution" && before && before.point !== current.point) {
                throw new Error(
                    `pocket.contribute ${current.id}: already used for ${before.point}; give ${current.point} another id`,
                );
            }

            // The same again (a component that adds as it draws) keeps what is there and draws nothing again: a new
            // object would get a new revision (`revisionOf`), and the actions under answers would draw again.
            // The 2 handles then share 1 item: either one's update or remove changes it.
            if (sameSpec(before, current)) {
                current = before;
            } else {
                record.adds[kind].set(current.id, current);

                if (MARKDOWN_KINDS.has(kind)) {
                    markdownChanged();
                }

                if (kind === "surfaceComponent") {
                    surfaceComponentsChanged();
                }

                if (kind === "sessionChips") {
                    chipsRev++;
                }

                if (kind === "sessionSearch") {
                    wordsRev++;
                }

                redraw();
            }
        }

        return Object.freeze({
            update(patch) {
                tick(record);

                if (typeof patch !== "object" || patch === null) {
                    throw new Error(`pocket.${kind} ${current.id}: update takes an object`);
                }

                if (!live() || record.adds[kind].get(current.id) !== current) {
                    return;
                }

                const next = { ...current, ...patch, id: current.id };

                if (kind === "contribution" && next.point !== current.point) {
                    throw new Error(
                        `pocket.contribute ${current.id}: contribute another id to another point`,
                    );
                }

                // Nothing changed (an update on every draw): nothing draws again.
                if (sameSpec(current, next)) {
                    return;
                }

                check(kind, next, record.module);
                current = next;
                record.adds[kind].set(current.id, current);

                if (MARKDOWN_KINDS.has(kind)) {
                    markdownChanged();
                }

                if (kind === "surfaceComponent") {
                    surfaceComponentsChanged();
                }

                if (kind === "sessionChips") {
                    chipsRev++;
                }

                if (kind === "sessionSearch") {
                    wordsRev++;
                }

                redraw();
            },
            remove() {
                tick(record);

                if (live() && record.adds[kind].get(current.id) === current) {
                    record.adds[kind].delete(current.id);

                    if (MARKDOWN_KINDS.has(kind)) {
                        markdownChanged();
                    }

                    if (kind === "surfaceComponent") {
                        surfaceComponentsChanged();
                    }

                    if (kind === "sessionChips") {
                        chipsRev++;
                    }

                    if (kind === "sessionSearch") {
                        wordsRev++;
                    }

                    redraw();
                }
            },
        });
    };

    const listen = (name, event, run) => {
        tick(record);

        if (typeof run !== "function") {
            throw new Error(`pocket.${name}: give it a function`);
        }

        const listener = { event, run: () => run() };

        if (live()) {
            record.listeners.add(listener);
        }

        return () => record.listeners.delete(listener);
    };

    /** Its own folder's address, `/x/<module>/<version>/`, where its stylesheets are. */
    const folder = () => new URL(".", new URL(record.url, location.href));

    return Object.freeze({
        version: POCKET_API,
        host: Object.freeze({ runtime: "web" }),
        ui,
        get pocketVersion() {
            return store.state.server?.pocketVersion;
        },
        module: record.module,
        title: record.title,
        // Drawing: the app's own Preact and htm, so components and hooks work with its renderer.
        h,
        html,
        Fragment,
        useState,
        useEffect,
        useLayoutEffect,
        useRef,
        useMemo,
        useCallback,
        useReducer,
        // The app's pieces, so an extension looks like the rest of the app.
        Icon,
        Spinner,
        Loader,
        Markdown,
        Switch,
        Confirm,
        // What a panel of the app's own kind needs.
        HtmlPreview,
        Marked,
        PlaceTile,
        Slide,
        useBack,
        reservedKey,
        keyHint: (id) => keyHint(itemId(record, { id })),
        isPanelOpen: (id) => live() && opened(record, { panel: id }),
        usePresence,
        useScrollMore,
        useSlide,
        dragWidth,
        panelsBeside,
        /** Each line of code as a node, in the app's colors: nodes, so that no module's HTML goes into the page. */
        highlight: (lines, lang) =>
            highlightLines(lines, lang).map((line, index) =>
                h("span", { key: index, dangerouslySetInnerHTML: { __html: line } }),
            ),
        // Times in the app's words, so a module says them as the rest of the app does.
        formatAgo,
        formatDuration,
        /** Who uses this tab. */
        me: () => {
            tick(record);

            const me = store.state.me;

            return me ? { id: me.id, name: me.name, role: me.role } : null;
        },
        /** The session open in this tab, or null. */
        conversationId: () => {
            tick(record);

            return store.state.conversationId;
        },
        /**
         * Hear which session the tab shows: `listener` gets its id (or null) now, and again each time it changes. Returns
         * how to stop; it stops with this version of the module too.
         */
        onConversation(listener) {
            tick(record);

            if (typeof listener !== "function") {
                throw new Error("pocket.onConversation: give it a function");
            }

            if (!live()) {
                return () => {};
            }

            let shown = store.state.conversationId;

            const hear = (id) => {
                try {
                    listener(id);
                } catch (error) {
                    console.error(`${record.title}: an onConversation listener failed`, error);
                }
            };

            const stop = store.subscribe((state) => {
                if (state.conversationId !== shown && liveRecord(record)) {
                    shown = state.conversationId;
                    hear(shown);
                }
            });

            record.disposers.push(stop);
            hear(shown);

            return stop;
        },
        /**
         * A page of the people's messages in the session the tab shows, oldest first: the newest `limit` (50 by default,
         * up to 200), or those before the cursor `before` that a page gave. Its `before` is null at the start. Rejects
         * with `status` 409 when the cursor is stale (the context changed), and with an AbortError when `signal` aborts.
         */
        async messages(options = {}) {
            tick(record);

            const { before = null, limit = 50, signal } = options ?? {};

            if (before !== null && !(typeof before === "string" && /^[1-9]\d*$/.test(before))) {
                throw new Error("pocket.messages: before is a cursor that a page gave, or null");
            }

            if (!Number.isInteger(limit) || limit < 1 || limit > MESSAGES_MAX) {
                throw new Error(
                    `pocket.messages: limit is a whole number from 1 to ${MESSAGES_MAX}`,
                );
            }

            const conversationId = store.state.conversationId;

            if (!live() || conversationId === null) {
                return Object.freeze({ conversationId, messages: [], before: null });
            }

            const query = new URLSearchParams({ limit: String(limit) });

            if (before !== null) {
                query.set("before", before);
            }

            const page = await api(`c/${conversationId}/messages?${query}`, undefined, { signal });
            const { view, users, me } = store.state;
            // Who wrote each: known only while the tab still shows that session.
            const authors = view.conversation?.id === conversationId ? view.authors : undefined;

            return Object.freeze({
                conversationId,
                before: page.before === null ? null : String(page.before),
                messages: page.messages.map((entry) => {
                    const text = writtenText(entry);
                    const userId = authors?.[entry.id];
                    const person = users.find((user) => user.id === userId);

                    return Object.freeze({
                        id: String(entry.id),
                        text: text.slice(0, MESSAGE_TEXT),
                        clipped: text.length > MESSAGE_TEXT,
                        by: Object.freeze({
                            id: userId ?? null,
                            name:
                                person?.name ??
                                entry.from ??
                                (userId === me?.id ? me?.name : null) ??
                                null,
                        }),
                        at: entry.at ?? null,
                    });
                }),
            });
        },
        /**
         * Scroll the transcript of the session the tab shows to a message, loading earlier entries first when needed,
         * and highlight it. Resolves true once it shows; false when it is not in this session's transcript, the session
         * changed, or a newer reveal came first. A sheet that shows closes.
         */
        reveal(id) {
            tick(record);

            const entryId = typeof id === "string" && /^[1-9]\d*$/.test(id) ? Number(id) : id;

            if (typeof entryId !== "number" || !Number.isSafeInteger(entryId) || entryId <= 0) {
                throw new Error("pocket.reveal: give it the id of a message");
            }

            if (!live() || store.state.conversationId === null) {
                return Promise.resolve(false);
            }

            return jumpToEntry(entryId, { quiet: true });
        },
        /**
         * How this browser shows one of this module's inputs (`web.presentEntry` on the server). `kind` is
         * `x.<module>.<name>`. With a mode, it sets it: `open` is the message, `folded` is one line, and `hidden` keeps
         * the turn and shows nothing until Find. The same mode again changes nothing. Without one, it returns this
         * browser's choice, or undefined when there is none yet (the row is folded then).
         */
        entryPresentation(kind, ...mode) {
            tick(record);

            if (mode.length === 0) {
                return modulePresentationMode(kind, { module: record.module });
            }

            setPresentationMode(kind, mode[0], { module: record.module });

            return undefined;
        },
        /** Go home as the app's own Home does, from a session, a page, or a board. */
        openHome() {
            tick(record);

            if (change()) {
                toSessions();
            }
        },
        /** Open through the app's normal navigation; the server checks access on connection. */
        openConversation: (id, options) => {
            tick(record);

            const value = typeof id === "string" && /^[1-9]\d*$/.test(id) ? Number(id) : id;

            if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
                throw new Error("pocket.openConversation: give a positive conversation id");
            }

            // The artifact option names one of that session's artifacts; anything else in it is ignored.
            const artifact = typeof options?.artifact === "string" ? options.artifact : "";
            const version = options?.version;
            const dictate = options?.dictate === true;

            navigate(
                value,
                artifact === ""
                    ? undefined
                    : {
                          sheet: {
                              type: "viewer",
                              id: artifact,
                              ...(Number.isSafeInteger(version) && version > 0 ? { version } : {}),
                          },
                      },
            );

            // The session's message box starts dictation when it shows (`voice.js`), unless the person goes elsewhere
            // first: then the mic must not start when they come back.
            if (dictate) {
                const request = dictateInSession(value);
                let arrived = store.state.conversationId === value;
                const stop = store.subscribe((state) => {
                    if (!request.waits()) {
                        stop();
                    } else if (state.conversationId === value) {
                        arrived = true;
                    } else if (arrived) {
                        stop();
                        request.cancel();
                    }
                });
            }
        },
        /**
         * Call one of the module's routes: `api("status")` gets, `api("items", { name })` posts, and
         * `api("items/3", undefined, { method: "DELETE" })` deletes. Rejects with an error with the server's words, or
         * for a path that would lead out of the module's routes.
         */
        api: (path, body, options) => {
            // Counted at once, so that a loop of calls that holds the page is stopped; once it is, the call throws, as
            // the others do, so that a loop that only calls this ends too.
            tick(record);

            return (async () => api(routeOf(record.module, path), body, options))();
        },
        /**
         * The module's settings (`web.settings` on the server) as the person in this tab may read them: `{ fields,
         * values, set }`, with a secret's value left out (only whether it is `set`).
         */
        settings: () => {
            tick(record);

            return (async () => api(`extension-settings/${encodeURIComponent(record.module)}`))();
        },
        /** Hear when the owner changes the module's settings; returns how to stop. */
        onSettings: (run) => listen("onSettings", SETTINGS_EVENT, run),
        /** Read or change this person's own non-secret preferences for the module. */
        preferences(change) {
            tick(record);

            if (!live()) {
                return Promise.reject(new Error("This version of the module is not loaded"));
            }

            const path = `extension-preferences/${encodeURIComponent(record.module)}`;

            return change === undefined ? api(path) : api(path, change, { method: "PUT" });
        },
        onPreferences: (run) => listen("onPreferences", "pocket:preferences", run),
        /** Hear an event the module sends (`web.send` on the server); returns how to stop. */
        on(event, run) {
            tick(record);

            if (typeof event !== "string" || typeof run !== "function") {
                throw new Error("pocket.on: give it an event name and a function");
            }

            const listener = { event, run };

            if (live()) {
                record.listeners.add(listener);
            }

            return () => record.listeners.delete(listener);
        },
        /** A short notice, as the app's own: `info`, `warning`, or `error`. A few at a time (`NOTICES`). */
        notify(level, message) {
            tick(record);

            if (live()) {
                noticeFrom(record, LEVELS.has(level) ? level : "info", String(message));
            }
        },
        // ─── Points and services, which any module can offer another (`points.js`) ───
        definePoint(id, spec) {
            const handle = add("point", { ...spec, id }, "definePoint");

            return Object.freeze({ id: pointName(record.module, id), ...handle });
        },
        contribute: (point, spec) => add("contribution", { ...spec, point }, "contribute"),
        /** A hook, so not counted as a call: a list's rows can each use it. */
        usePoint: (name) => usePoint(record, name),
        provide(service) {
            registering(record, "provide", () => {
                tick(record);

                try {
                    checkService(service);
                } catch (error) {
                    throw new Error(`pocket.provide: ${error.message}`);
                }

                if (record.service !== undefined) {
                    throw new Error("pocket.provide: a module provides one service");
                }

                if (live()) {
                    record.service = service;

                    if (record.status === "ready") {
                        offer(record, service);
                        redraw();
                    }
                }
            });
        },
        /** What a module that runs here offers. Not counted as a call either: components read it as they draw. */
        use(module) {
            if (typeof module !== "string") {
                throw new Error("pocket.use: name a module");
            }

            return serviceOf(module);
        },
        onService(module, run) {
            tick(record);

            if (typeof module !== "string" || typeof run !== "function") {
                throw new Error("pocket.onService: name a module, and give a function");
            }

            return live() ? onService(record, module, run) : () => {};
        },
        // A view is a contribution to one of the app's own places.
        view(spec) {
            const { slot, ...rest } = typeof spec === "object" && spec !== null ? spec : {};
            const handle = add("contribution", { ...rest, point: slot }, "view");

            return Object.freeze({
                ...handle,
                update(patch) {
                    const { slot: next = slot, ...changes } = patch ?? {};

                    handle.update(patch ? { ...changes, point: next } : patch);
                },
            });
        },
        rail: (spec) => add("rail", spec),
        menu: (spec) => add("menu", spec),
        launcher: (spec) => add("launcher", spec),
        page: (spec) => add("page", spec),
        sheet: (spec) => add("sheet", spec),
        panel: (spec) => add("panel", spec),
        status: (spec) => add("status", spec),
        topbar: (spec) => add("topbar", spec),
        place: (spec) => add("place", spec),
        composerButton: (spec) => add("composerButton", spec),
        replyAction: (spec) => add("replyAction", spec),
        sessionChips: (spec) => add("sessionChips", spec),
        sessionAction: (spec) => add("sessionAction", spec),
        sessionFilter: (spec) => add("sessionFilter", spec),
        sessionSearch: (spec) => add("sessionSearch", spec),
        composerKey: (spec) => add("composerKey", spec),
        dictation: (spec) => add("dictation", spec),
        speech: (spec) => add("speech", spec),
        fence: (spec) => add("fence", spec),
        mathInline: (spec) => add("mathInline", spec),
        fileViewer: (spec) => add("fileViewer", spec),
        mention: (spec) => add("mention", spec),
        /** How this browser draws a surface component the module registered on the server (`web.surfaceComponent`). */
        surfaceComponent: (spec) =>
            add("surfaceComponent", { ...(spec ?? {}), id: String(spec?.type ?? "") }),
        /** Put text into the message box, after what is there, for the person to send: never sent by itself. */
        insertText(text, options) {
            tick(record);

            if (typeof text !== "string" || text.length > INSERT_MAX) {
                throw new Error(`pocket.insertText: give it text, up to ${INSERT_MAX} characters`);
            }

            if (live() && store.state.conversationId !== null) {
                insertIntoComposer(text, [], {
                    inline: options?.inline === true,
                    fileMention: options?.mention === true,
                });
            }
        },
        pip: Object.freeze({
            /** Give PiP text as the person's message: in its box to review, or sent after a tap (`askPipFrom`). */
            ask(text, options) {
                tick(record);

                if (typeof text !== "string" || text.trim() === "" || text.length > INSERT_MAX) {
                    throw new Error(`pocket.pip.ask: give it text, up to ${INSERT_MAX} characters`);
                }

                if (!live()) {
                    return Promise.resolve({
                        ok: false,
                        reason: "This version of the module is not loaded",
                    });
                }

                return askPipFrom(`the extension “${record.title}”`, text, options?.send === true);
            },
        }),
        /**
         * Hide or reorder a slot's items, the app's own too, for the people who load this module: what a person chooses
         * in Appearance → Layout wins. Again for the same slot replaces it; `remove` takes it back.
         */
        arrange(slot, arrangement) {
            tick(record);

            const current = arrangementOf(slot, arrangement);

            if (live()) {
                record.arrangements.set(slot, current);
                redraw();
            }

            return Object.freeze({
                remove() {
                    tick(record);

                    if (live() && record.arrangements.get(slot) === current) {
                        record.arrangements.delete(slot);
                        redraw();
                    }
                },
            });
        },
        /** How calls of one of its tools show: their line, a group's summary, and the result in the opened step. */
        toolCall(spec) {
            tick(record);

            const current = registering(record, "toolCall", () => toolCallOf(record, spec));

            if (current === null) {
                return Object.freeze({ remove() {} });
            }

            if (live()) {
                record.calls.set(current.tool, current);
                describersChanged();
                redraw();
            }

            return Object.freeze({
                remove() {
                    tick(record);

                    if (live() && record.calls.get(current.tool) === current) {
                        record.calls.delete(current.tool);
                        describersChanged();
                        redraw();
                    }
                },
            });
        },
        // Its own page and sheet only, and only while this version is loaded: a timer that outlived it opens or closes
        // nothing, not even the page of the version after it.
        openPage(id) {
            tick(record);

            if (!isId(id)) {
                throw new Error("pocket.openPage: give it the id of one of its pages");
            }

            if (change()) {
                openPage(record.module, id);
            }
        },
        closePage() {
            tick(record);

            if (live() && store.state.page?.module === record.module && change()) {
                closePage();
            }
        },
        openPanel(id) {
            tick(record);

            if (!isId(id)) {
                throw new Error("pocket.openPanel: give it the id of one of its panels");
            }

            if (change()) {
                openExtPanel(record.module, id);
            }
        },
        closePanel() {
            tick(record);

            if (live() && selectedPanel()?.module === record.module && change()) {
                closeExtPanel();
            }
        },
        openSheet(id, props) {
            tick(record);

            if (!isId(id)) {
                throw new Error("pocket.openSheet: give it the id of one of its sheets");
            }

            if (props !== undefined && (typeof props !== "object" || props === null)) {
                throw new Error("pocket.openSheet: its props are an object");
            }

            if (change()) {
                openExtensionSheet(record.module, id, props);
            }
        },
        closeSheet() {
            tick(record);

            const sheet = store.state.sheet;

            if (live() && sheet?.type === "ext" && sheet.module === record.module && change()) {
                closeSheet();
            }
        },
        /**
         * Load a stylesheet from the browser module's folder (`look.css`); it goes with this version. One that does
         * not load says so in a notice. The promise says whether it applies: false when it does not load, or this
         * version goes first. It never rejects, for the many who do not wait for it.
         */
        style(path) {
            tick(record);

            if (!live()) {
                return Promise.resolve(false);
            }

            const base = folder();
            let href;

            try {
                href = new URL(String(path), base);
            } catch {
                href = null;
            }

            if (
                href === null ||
                href.origin !== base.origin ||
                !href.pathname.startsWith(base.pathname)
            ) {
                throw new Error(
                    `pocket.style: ${JSON.stringify(String(path))} is not in the module's own folder`,
                );
            }

            // In the app's own layer (index.html), after its rules: it wins and loses against them by specificity and
            // order, as a stylesheet of its own would, and the theme's layer stays above both. The address is the URL
            // parser's, so it holds no quote or backslash to end the string early.
            const sheet = document.createElement("style");

            sheet.textContent = `@import url("${href.href.replace(/["\\\n]/g, encodeURIComponent)}") layer(pocket);`;
            sheet.dataset.extension = record.module;

            return new Promise((resolve) => {
                const settle = (event) => {
                    sheet.removeEventListener("load", settle);
                    sheet.removeEventListener("error", settle);

                    const here = live() && sheet.isConnected;

                    if (event?.type === "error" && here) {
                        console.warn(`${record.title}: ${href.href} did not load`);
                        noticeFrom(
                            record,
                            "warning",
                            `${record.title}: its stylesheet ${String(path)} did not load`,
                        );
                    }

                    resolve(event?.type === "load" && here);
                };

                sheet.addEventListener("load", settle);
                sheet.addEventListener("error", settle);
                record.disposers.push(() => {
                    sheet.remove();
                    settle();
                });
                document.head.append(sheet);
            });
        },
        /** Run `dispose` when this version goes: an edit, or the module turned off. Gone or failed already: now. */
        onDispose(dispose) {
            tick(record);

            if (typeof dispose !== "function") {
                throw new Error("pocket.onDispose: give it a function");
            }

            if (!live()) {
                cleanUp(record, dispose);

                return;
            }

            record.disposers.push(dispose);
        },
    });
}

// ─── Tool calls: how a module's own tools show ───────────────────────────────

/**
 * A copy of what `pocket.toolCall` was given, once it holds; null from a server that does not say which tools are the
 * module's, where calls keep the default display. A module describes only the tools its own module installs, by the
 * very names Pi runs them by, so it never changes how another's calls show (a command shown as something else).
 */
function toolCallOf(record, spec) {
    if (typeof spec !== "object" || spec === null) {
        throw new Error("pocket.toolCall: give it an object");
    }

    const copy = { ...spec };
    const name = `pocket.toolCall ${String(copy.tool)}`;

    if (typeof copy.tool !== "string") {
        throw new Error("pocket.toolCall: give it the name of one of its tools");
    }

    if (record.tools === null) {
        return null;
    }

    if (!record.tools.includes(copy.tool)) {
        throw new Error(`${name}: it is not one of this module's tools`);
    }

    if (typeof copy.label !== "function") {
        throw new Error(`${name}: give it a label function`);
    }

    for (const field of ["subject", "summary", "outcome", "component"]) {
        if (copy[field] !== undefined && typeof copy[field] !== "function") {
            throw new Error(`${name}: ${field} is a function`);
        }
    }

    for (const field of ["icon", "iconPath"]) {
        if (copy[field] !== undefined && typeof copy[field] !== "string") {
            throw new Error(`${name}: ${field} is text`);
        }
    }

    return copy;
}

/** The longest an extension's outcome shows, on the right of a call's line. */
const OUTCOME_TEXT = 40;

/** The module that describes a tool's calls, first in the server's order, and what it gave. */
function describerOf(tool) {
    for (const module of order) {
        const record = modules.get(module);

        // Only a tool its module still installs: one a newer version took away is no longer its own.
        if (
            liveRecord(record) &&
            record.calls.has(tool) &&
            (record.tools === null || record.tools.includes(tool))
        ) {
            return { record, spec: record.calls.get(tool) };
        }
    }

    return undefined;
}

/** Describers that failed, said once each in the console: they are asked again at every draw. */
const toldFailures = new Set();

/**
 * What a describer gives for a call's arguments (a copy, so it cannot change them), as one line of text up to `max`
 * long; undefined when it throws or gives anything else.
 */
function described(record, tool, field, run, args, max) {
    let value;

    try {
        value = run(structuredClone(args));
    } catch (error) {
        const key = `${record.module}:${tool}:${field}`;

        if (!toldFailures.has(key)) {
            toldFailures.add(key);
            console.error(`${record.title}: describing a ${tool} call (${field}) failed`, error);
        }

        return undefined;
    }

    if (typeof value !== "string") {
        return undefined;
    }

    const line = value.replace(/\s+/g, " ").trim();

    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

setCallDescriber((tool, args) => {
    const found = describerOf(tool);

    if (found === undefined) {
        return undefined;
    }

    const { record, spec } = found;
    const label = described(record, tool, "label", spec.label, args, 80);
    const subject =
        spec.subject === undefined
            ? ""
            : described(record, tool, "subject", spec.subject, args, 160);

    if (!label || subject === undefined) {
        return undefined;
    }

    return {
        label,
        subject,
        ...(spec.icon === undefined && spec.iconPath === undefined
            ? {}
            : { iconPath: pathOf(spec) }),
    };
});

setCallSummary((tool, args) => {
    const found = describerOf(tool);

    if (found?.spec.summary === undefined) {
        return undefined;
    }

    const { record, spec } = found;
    let kind;

    try {
        kind = spec.summary(structuredClone(args));
    } catch (error) {
        const key = `${record.module}:${tool}:summary`;

        if (!toldFailures.has(key)) {
            toldFailures.add(key);
            console.error(`${record.title}: summing up a ${tool} call failed`, error);
        }

        return undefined;
    }

    const word = (value) => typeof value === "string" && value.trim() !== "" && value.length <= 60;

    if (
        typeof kind !== "object" ||
        kind === null ||
        !word(kind.verb) ||
        (kind.noun !== undefined && !word(kind.noun)) ||
        (kind.by !== undefined && !word(kind.by))
    ) {
        return undefined;
    }

    return {
        verb: kind.verb.trim(),
        ...(kind.noun === undefined ? {} : { noun: kind.noun.trim() }),
        ...(kind.by === undefined ? {} : { by: kind.by }),
    };
});

// The result of a module's own tool: `transcript-activity.js` asks, and keeps the line, the decision, and every call that
// waits, or was denied or stopped.
setCallView((tool) => {
    const { record, spec } = describerOf(tool) ?? {};

    if (spec?.outcome === undefined && spec?.component === undefined) {
        return undefined;
    }

    const current = () => liveRecord(record) && record.calls.get(tool) === spec;

    return {
        outcome:
            spec.outcome &&
            ((call) => described(record, tool, "outcome", spec.outcome, call, OUTCOME_TEXT)),
        draw:
            spec.component &&
            (({ call, load }, original) =>
                inPlaceOf(original, {
                    record,
                    spec,
                    current,
                    problem: "tool-result",
                    name: `The result of ${tool}`,
                    // Another try once it ends, and once it is whole.
                    reset: `${call.state} ${call.clipped}`,
                    props: { call },
                    // It gives nothing back, so one from a version that went only does nothing.
                    asks: { load: async () => (current() ? load() : undefined) },
                })),
    };
});

// ─── Opening what extensions added ───────────────────────────────────────────

/**
 * Show a module's page in the conversation's place, where the subagents board shows. What is over that place (a sheet,
 * the launcher) closes, so that back closes first what shows on top.
 */
export function openPage(module, id) {
    if (!isId(id)) {
        return;
    }

    store.set({
        page: { module, id },
        sheet: null,
        launcher: false,
        board: false,
        boardAgents: null,
        drawer: false,
    });
}

export const closePage = () => store.set({ page: null });

/**
 * The `close` a page's component gets: it closes that page, of that version of its module, while it shows, and nothing
 * else (another page, the next version's) when called later.
 */
function pageCloser(record, id) {
    return () => {
        const { page } = store.state;

        if (liveRecord(record) && page?.module === record.module && page.id === id) {
            closePage();
        }
    };
}

/** The `close` a sheet's component gets: it closes that sheet of that version while it shows, and no other sheet. */
function sheetCloser(record, id) {
    return () => {
        const { sheet } = store.state;

        if (
            liveRecord(record) &&
            sheet?.type === "ext" &&
            sheet.module === record.module &&
            sheet.sheetId === id
        ) {
            closeSheet();
        }
    };
}

/**
 * Show a module's panel beside the conversation, in the place the Browser, Files, and People panels take (one of them at
 * a time); where the screen is narrow, it covers the conversation. A page or the board in the conversation's place, and
 * what is over it, close, so the panel shows.
 */
export function openExtPanel(module, id) {
    if (!isId(id)) {
        return;
    }

    const record = modules.get(module);
    const spec = record?.adds.panel.get(id);

    if (!dockAvailable(spec)) {
        return;
    }

    closePeople();
    store.set({
        ...panelPatch(module, id, spec && itemId(record, spec)),
        page: null,
        board: false,
        boardAgents: null,
        sheet: null,
        launcher: false,
        drawer: false,
    });
}

export function closeExtPanel() {
    // Its active border goes to the conversation, not nowhere.
    if (
        ["extension-panel", "browser-panel", "files-panel"].includes(
            document.documentElement.dataset.focus,
        )
    ) {
        document.documentElement.dataset.focus = "pane";
    }

    store.set({ extPanel: null, browserOpen: false, filesOpen: false });
}

const canShowPanel = (state) => state.conversationId !== null && !state.missing;
const selectedPanel = (state = store.state) => panelTarget(state, modules, itemId);

/** The extension panel shows now: one asked for, in a conversation that is there. `App` draws it by this. */
export function extPanelShown(state = store.state) {
    const target = selectedPanel(state);

    return (
        target != null &&
        canShowPanel(state) &&
        dockAvailable(modules.get(target.module)?.adds.panel.get(target.id))
    );
}

/** The `close` a panel's component gets: it closes that panel of that version while it shows, and no other panel. */
function panelCloser(record, id) {
    return () => {
        const extPanel = selectedPanel();

        if (liveRecord(record) && extPanel?.module === record.module && extPanel.id === id) {
            closeExtPanel();
        }
    };
}

/** Whether what a button opens shows now: its page or its panel. A second tap then closes it. */
function opened(record, spec) {
    const { page } = store.state;
    const extPanel = selectedPanel();

    if (spec.page !== undefined) {
        return page?.module === record.module && page.id === spec.page;
    }

    return (
        spec.panel !== undefined && extPanel?.module === record.module && extPanel.id === spec.panel
    );
}

/** Open a module's sheet. From the session list (`over`), over the drawer, which stays, as a held row's sheet does. */
function openExtensionSheet(module, id, props = {}, over = false) {
    const sheet = { type: "ext", module, sheetId: id, id: `${module}:${id}`, props };

    if (over) {
        store.set({ sheet });
    } else {
        openSheet(sheet);
    }
}

/**
 * Do what a rail button, menu row, or launcher action says: open its page or sheet, or run its function. A function that
 * fails, at once or later (an async one), says so in a notice.
 */
function activate(record, spec, input, over = false) {
    const failed = (error) => {
        console.error(`${record.title}: ${spec.id} failed`, error);
        noticeFrom(record, "error", `${record.title}: ${reason(error)}`);
    };

    try {
        if (spec.page !== undefined) {
            openPage(record.module, spec.page);
        } else if (spec.sheet !== undefined) {
            openExtensionSheet(record.module, spec.sheet, input, over);
        } else if (spec.panel !== undefined) {
            openExtPanel(record.module, spec.panel);
        } else if (spec.run !== undefined) {
            Promise.resolve(input === undefined ? spec.run() : spec.run(input)).catch(failed);
        }
    } catch (error) {
        failed(error);
    }
}

/** What every loaded module added of a kind: modules in the order the server lists them, each's in the order added. */
function added(kind) {
    const at = (record) => {
        const index = order.indexOf(record.module);

        return index === -1 ? order.length : index;
    };

    return [...modules.values()]
        .sort((a, b) => at(a) - at(b))
        .flatMap((record) => [...record.adds[kind].values()].map((spec) => ({ record, spec })));
}

// The recognizers modules give the mic (`voice.js`): the first live one, in the server's order, is used.
setDictations(() =>
    added("dictation")
        .filter(({ record }) => liveRecord(record))
        .map(({ spec }) => ({ label: spec.label, recognition: () => spec.recognition() })),
);

// Speech providers modules give Assistant mode (`speech.js`): the first live one, in the server's order, is used.
setSpeeches(() =>
    added("speech")
        .filter(({ record }) => liveRecord(record))
        .map(({ spec }) => ({
            label: spec.label,
            speak: (text, options) => spec.speak(text, options),
            ...(typeof spec.prepare === "function"
                ? { prepare: (text, options) => spec.prepare(text, options) }
                : {}),
            ...(typeof spec.unlock === "function" ? { unlock: () => spec.unlock() } : {}),
        })),
);

// The keys modules give the message boxes (`box-keys.js`), each run as its module: a failure says so in a notice.
setBoxKeys(() =>
    added("composerKey")
        .filter(({ record }) => liveRecord(record))
        .map(({ record, spec }) => ({
            keys: parseKeys(spec.keys),
            keysText: spec.keys,
            label: spec.label,
            module: record.title,
            run: (box) => spec.run(box),
            failed: (error) => {
                console.error(`${record.title}: ${spec.id} failed`, error);
                noticeFrom(record, "error", `${record.title}: ${reason(error)}`);
            },
        })),
);

/** An extension's icon: its own path, one of the app's by name, or a square of four when it gave none it knows. */
const pathOf = (spec) => spec.iconPath ?? (iconPath(spec.icon ?? "") || iconPath("grid"));

/** The most of a badge's text kept (its button shows less, cut with an ellipsis), for its button's label. */
const BADGE_TEXT = 24;

/** What tells the characters a reader sees as one (an emoji with its joiners, a letter with its accent), made once. */
const segmenter =
    typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
        : null;
/** How much of a badge's text is looked at: all that can show, and far more. */
const BADGE_HEAD = 1000;

/** The first `count` characters of `text` as a reader sees them, looking at its start only. */
function firstCharacters(text, count) {
    const head = text.slice(0, BADGE_HEAD);
    const characters = [];

    for (const piece of segmenter === null ? head : segmenter.segment(head)) {
        characters.push(typeof piece === "string" ? piece : piece.segment);

        if (characters.length >= count) {
            break;
        }
    }

    return characters;
}

/** What each button's badge shows, worked out once for each version of the button: a draw that changes none reads it. */
const shownBadges = new WeakMap();

function badgeFor(spec) {
    let shown = shownBadges.get(spec);

    if (shown === undefined) {
        shown = badgeOf(spec.badge);
        shownBadges.set(spec, shown);
    }

    return shown;
}

/**
 * A rail button's badge as it shows: as the app's own counts, none at 0 and "99+" above 99 (Infinity too); NaN and
 * -Infinity show nothing, other numbers as they are; text, trimmed, with "" and "0" as nothing, and long text cut whole
 * characters at a time.
 */
function badgeOf(badge) {
    if (typeof badge === "number") {
        if (Number.isNaN(badge) || badge === 0 || badge === -Infinity) {
            return "";
        }

        return badge > 99 ? "99+" : String(badge);
    }

    // Trimmed first, so spaces before it never hide or cut it; only then is its start looked at, which bounds the cost
    // of a huge one without changing what shows of one that fits.
    const text = typeof badge === "string" ? badge.trim() : "";

    if (text === "" || text === "0") {
        return "";
    }

    const characters = firstCharacters(text, BADGE_TEXT + 1);

    return characters.length > BADGE_TEXT || text.length > BADGE_HEAD
        ? `${characters.slice(0, BADGE_TEXT - 1).join("")}…`
        : text;
}

/**
 * How this tab's copy of a module's browser module stands, for the Extensions sheet: `loading`, `ready`, `failed` (with
 * its `error`), or `off` in safe mode; undefined when this tab loads none.
 */
export function browserModuleState(module, url) {
    const record = modules.get(module);

    if (record === undefined || (url !== undefined && record.url !== url)) {
        return safeMode() && order.includes(module) ? { status: "off", error: null } : undefined;
    }

    return { status: record.status, error: record.error };
}

/**
 * Whether a browser module that runs here has the sheet `sheetId`: the app opens a built-in module's own view from its
 * cards that way (Antigravity's run viewer, `agy-links.js`). False while it loads, when it is off, or not for this person.
 */
export function moduleSheetReady(module, sheetId) {
    const record = modules.get(module);

    return liveRecord(record) && record.adds.sheet.has(sheetId);
}

/** Open a module's sheet for the app, as its own `pocket.openSheet` would; false when `moduleSheetReady` is not. */
export function openModuleSheet(module, sheetId, props = {}) {
    if (!moduleSheetReady(module, sheetId)) {
        return false;
    }

    openExtensionSheet(module, sheetId, props);

    return true;
}

/**
 * A loaded browser module's custom settings sheet (`pocket.sheet({ ..., settings: true })`), if it registered one:
 * `{ id, title, open }`, or `null` when the module uses the generic Extensions settings form or is not ready.
 */
export function moduleSettingsSheet(moduleName) {
    const record = modules.get(moduleName);

    if (!liveRecord(record) || record.status !== "ready") {
        return null;
    }

    for (const spec of record.adds.sheet.values()) {
        if (spec.settings === true) {
            return {
                id: spec.id,
                title: spec.title,
                open: () => openExtensionSheet(record.module, spec.id, {}),
            };
        }
    }

    return null;
}

/**
 * Primary UI entry points registered by a loaded browser module, for the Extensions inspector:
 * `{ kind, label, where, open }`, where `open` opens it when possible now (null when only descriptive
 * or when a panel needs an open session first).
 */
export function moduleEntryPoints(moduleName) {
    const record = modules.get(moduleName);

    if (!liveRecord(record)) {
        return [];
    }

    const settingsSheet = moduleSettingsSheet(moduleName);
    const points = [];
    const seen = new Set();
    const targetKey = (spec, fallback) =>
        spec.sheet !== undefined
            ? `sheet:${spec.sheet}`
            : spec.page !== undefined
              ? `page:${spec.page}`
              : spec.panel !== undefined
                ? `panel:${spec.panel}`
                : fallback;

    const openerFor = (spec) => {
        if (spec.sheet !== undefined && spec.sheet === settingsSheet?.id) {
            return null;
        }

        if (spec.panel !== undefined && !canShowPanel(store.state)) {
            return null;
        }

        return () => {
            if (spec.sheet === undefined) {
                closeSheet();
            }

            activate(record, spec);
        };
    };

    for (const spec of record.adds.menu.values()) {
        const key = targetKey(spec, `menu:${spec.id}`);

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        points.push({
            kind: "menu",
            label: spec.label,
            exact: `${spec.label} from ${MENU_GROUPS[spec.group ?? "app"].exact}`,
            where: `${MENU_GROUPS[spec.group ?? "app"].where} → ${spec.label}`,
            open: openerFor(spec),
        });
    }

    for (const spec of record.adds.rail.values()) {
        const key = targetKey(spec, `rail:${spec.id}`);

        // The item with several pins has no row, and opens nothing itself.
        if (seen.has(key) || spec.pins !== undefined) {
            continue;
        }

        const where = { activity: "Activity", navigation: "Navigation" }[spec.group] ?? "Tools";

        seen.add(key);
        points.push({
            kind: "rail",
            label: spec.title,
            exact: `${spec.title} from ${where}`,
            where: `${where} → ${spec.title}`,
            open: openerFor(spec),
        });
    }

    for (const spec of record.adds.panel.values()) {
        const key = `panel:${spec.id}`;

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        points.push({
            kind: "panel",
            label: spec.title,
            exact: `${spec.title} panel`,
            where: `Session panels → ${spec.title}`,
            open: canShowPanel(store.state) ? () => openExtPanel(record.module, spec.id) : null,
        });
    }

    for (const spec of record.adds.page.values()) {
        const key = `page:${spec.id}`;

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        points.push({
            kind: "page",
            label: spec.title,
            exact: `${spec.title} page`,
            where: `${spec.title} page`,
            open: () => openPage(record.module, spec.id),
        });
    }

    if (points.length === 0) {
        for (const spec of record.adds.launcher.values()) {
            const key = targetKey(spec, `launcher:${spec.id}`);

            if (seen.has(key)) {
                continue;
            }

            seen.add(key);
            points.push({
                kind: "launcher",
                label: spec.label,
                where: `Launcher → ${spec.label}`,
                open: openerFor(spec),
            });
        }
    }

    if (points.length === 0) {
        for (const spec of record.adds.sheet.values()) {
            points.push({
                kind: "sheet",
                label: spec.title,
                where: spec.title,
                open: () => openExtensionSheet(record.module, spec.id),
            });
            break;
        }
    }

    if (points.length === 0) {
        const places = [
            ["topbar", "Top bar"],
            ["place", "Places"],
            ["composerButton", "Message box"],
            ["replyAction", "Reply actions"],
            ["sessionFilter", "Session list"],
            ["sessionAction", "Session menu"],
            ["sessionChips", "Session list"],
            ["status", "Status bar"],
            ["composerKey", "Keyboard shortcuts"],
            ["dictation", "Dictation"],
            ["speech", "Speech"],
            ["fileViewer", "File viewer"],
            ["mention", "@ in the message box"],
        ];

        for (const [kind, where] of places) {
            if (record.adds[kind].size > 0 && !seen.has(where)) {
                seen.add(where);
                points.push({ kind, label: where, where, open: null });
            }
        }
    }

    // A button's words say where it goes, when another one here has the same name.
    for (const point of points) {
        const alike = points.filter(({ open, label }) => open && label === point.label);

        point.action = `Open ${alike.length > 1 ? (point.exact ?? point.label) : point.label}`;
    }

    // However many views it has, a person chooses them in one place: at their part of the app, or for more than one part
    // at the top, where whole layouts are.
    const slots = [
        ...new Set(Array.from(record.adds.contribution.values(), ({ point }) => point)),
    ].filter((point) => Object.hasOwn(VIEW_SLOTS, point));

    if (slots.length > 0) {
        const slot = slots.length === 1 ? slots[0] : undefined;

        points.push({
            kind: "view",
            action: "Choose in Layout",
            where: `Appearance → Layout${slot ? ` → ${VIEW_SLOTS[slot]}` : ""}`,
            open: () => openViewChoices(slot),
        });
    }

    return points;
}

// ─── Where they show ─────────────────────────────────────────────────────────

/** Stands for the app itself, for the plain controls of `work-recovery.js`: no module's name has a `:`. */
const PLAIN = Object.freeze({ module: "core:recovery", title: "Pi Pocket" });
const runs = (record) => record === PLAIN || liveRecord(record);
/** The module that Layout names beside an item. */
const moduleTitle = (record) => (record === PLAIN ? undefined : record.title);

/**
 * The controls of a kind, each with its item's name: what the modules added, and the app's plain ones that no module
 * gives now (`plainControls`).
 */
function controls(kind) {
    const list = added(kind).map(({ record, spec }) => ({
        record,
        spec,
        id: itemId(record, spec),
    }));
    const given = new Set(list.map(({ id }) => id));

    return [
        ...list,
        ...plainControls(kind)
            .filter(({ id }) => !given.has(id))
            .map((spec) => ({ record: PLAIN, spec, id: spec.id })),
    ];
}

/**
 * The rows that a module left out of Activity and Tools: what it hides of the rail (`pocket.arrange`), but not Running now,
 * where what runs is found and stopped. A pin is the person's own choice, and stays.
 */
const railHides = (id) =>
    id !== "core:running" &&
    order.some((module) => readyRecord(module)?.arrangements.get("rail")?.hide.includes(id));

/**
 * The rail buttons' rows in one of the navigation menus, `"tools"` or `"activity"`, in their order. A panel target names
 * its place so Tools can show the button there only once.
 */
export function extensionRailItems(group = "tools") {
    return controls("rail")
        .filter(
            (entry) =>
                entry.spec.pins === undefined &&
                (entry.spec.group ?? "tools") === group &&
                !railHides(entry.id) &&
                railAvailable(entry),
        )
        .sort((a, b) => railOrder(a.id) - railOrder(b.id))
        .map(railItem);
}

/** Where a rail item stands before the person moves it, and its row in Activity or Tools. */
export const railOrder = (id) => itemOrder(id, "rail") ?? SLOTS.rail.extensions;

const railAvailable = ({ record, spec }) =>
    runs(record) &&
    (record === PLAIN || record.adds.rail.get(spec.id) === spec) &&
    dockAvailable(spec) &&
    (spec.panel === undefined || canShowPanel(store.state));

/** A button's badge now: what its `getBadge` gives, else its own. */
const liveBadge = (spec) =>
    spec.getBadge === undefined
        ? badgeFor(spec)
        : badgeOf(dockValue(spec.getBadge, 0) || dockValue(spec.getBadge, ""));

/** A rail button as it is now: the facts that its pin draws from (`drawPin`), and its row in a menu as `node`. */
function railItem({ record, spec, id }) {
    const entry = { record, spec, id };
    const own = spec.pressed !== undefined;
    const open = own
        ? dockValue(spec.pressed, false)
        : opened(record, spec) || dockValue(spec.current, false);
    const toggles = own || spec.page !== undefined || spec.panel !== undefined;
    const badge = liveBadge(spec);
    const iconPath = pathOf(spec);
    const title = dockValue(spec.getTitle, spec.title);
    const hint = dockValue(spec.getHint, "");
    const [lit, news, alert] = [spec.lit, spec.news, spec.alert].map((read) =>
        dockValue(read, false),
    );

    const onClick = () => {
        if (!railAvailable(entry)) {
            return;
        }

        if (spec.sheet === undefined && spec.keepMenu !== true) {
            closeSheet();
        }

        if (opened(record, spec)) {
            closeOf(spec);
        } else {
            activate(record, spec);
        }
    };

    // A finger or the mouse goes down on it: to load ahead, or to hear a hold. `leave` closes what lies over the page.
    const onPointerDown =
        spec.press &&
        ((event, leave = closeSheet) =>
            railAvailable(entry) &&
            withRailPress(
                event,
                leave,
                () => railAvailable(entry),
                () => activate(record, { id: spec.id, run: () => spec.press(event, leave) }),
            ));

    return {
        id,
        title,
        label: spec.label ?? spec.title,
        module: record.title,
        iconPath,
        badge,
        open,
        toggles,
        lit,
        news,
        alert,
        onPointerDown,
        onClick,
        panelPlace: spec.panel === undefined ? null : itemId(record, { id: spec.panel }),
        node: html`<button
            key=${id}
            class=${`list-item menu-row tool-row rail-button ${id.startsWith("core:") ? `rail-${id.slice(5)}` : "rail-ext"} ${open ? "open" : ""} ${lit ? "lit" : ""}`}
            data-part="rail-button"
            data-state=${railState(open, lit)}
            title=${title}
            aria-label=${[spec.title, hint || badge, lit && "working", news && "something new"].filter(Boolean).join(", ")}
            aria-pressed=${toggles ? open : undefined}
            onPointerDown=${onPointerDown && ((event) => onPointerDown(event))}
            onClick=${onClick}
        >
            <${Icon} path=${iconPath} size=${19} stroke=${1.65} />
            <span class=${`tool-label ${hint ? "menu-row-label" : ""}`}>
                <span class="menu-name">${spec.title}</span>${hint && html`<small>${hint}</small>`}
            </span>
            ${badge !== "" && !hint && html`<span class="rail-count">${badge}</span>`}
            ${news && html`<span class="rail-news" aria-hidden="true"></span>`}
        </button>`,
    };
}

/** How the navigation shows a rail item: as a place that always shows, as one pin, or as several. */
function railDrawing(entry) {
    const { spec } = entry;

    if (spec.group === "navigation") {
        return {
            // `where` is `{ location, touchWide }`. Without a `shows` it is in the rail and in a phone's bar.
            place: (where) =>
                spec.shows === undefined || dockValue(spec.shows, false, where)
                    ? railItem(entry)
                    : null,
            render: () => null,
        };
    }

    return spec.pins === undefined
        ? { pin: true, render: ({ pin }) => pin?.(railItem(entry)) ?? null }
        : { pins: true, render: (context) => drawPins(entry, context) };
}

function drawPins(entry, { pin }) {
    const pins = pin ? severalPins(entry).map((each) => pin(each)) : [];

    return pins.length > 0 ? pins : null;
}

/** The pins that 1 rail item gives at once (`pins`), such as the favorite widgets, as `drawPin` reads them. */
function severalPins({ record, spec, id }) {
    const list = runs(record) ? dockValue(spec.pins, []) : [];

    return (Array.isArray(list) ? list : []).slice(0, PINS_MAX).flatMap((pin) => {
        if (typeof pin?.title !== "string" || typeof pin.run !== "function") {
            return [];
        }

        const name = String(pin.widget ?? pin.id ?? pin.title);

        return {
            // The app's own names stay as they were, for tests, themes and focus.
            id:
                pin.widget !== undefined && id === "core:open-widgets"
                    ? `widget:${name}`
                    : `${id}:${name}`,
            widget: pin.widget,
            title: pin.title,
            label: typeof pin.label === "string" ? pin.label : pin.title,
            iconPath: pathOf(pin),
            badge: badgeOf(pin.badge),
            open: pin.open === true,
            toggles: pin.toggles === true,
            alert: pin.alert === true,
            onClick: () => {
                if (runs(record)) {
                    closeSheet();
                    activate(record, { id: spec.id, run: pin.run });
                }
            },
        };
    });
}

/** Close what a button opened: its page or its panel. */
const closeOf = (spec) => (spec.page !== undefined ? closePage() : closeExtPanel());

/**
 * The menu's rows that extensions added: `{ id, key, label, hint, run }`, run closing the menu first. Where no module
 * gives one, as in safe mode, the plain ones that stand in for the app's own modules (`work-recovery.js`).
 */
export function extensionMenuItems(group = "app") {
    return controls("menu")
        .filter(({ spec }) => (spec.group ?? "app") === group && dockAvailable(spec))
        .map(({ record, spec, id }) => ({
            id,
            // The few of the app's own modules that stand before the app's rows in their group.
            first: itemOrder(id, "menu") !== undefined,
            key: `${record.module}:${spec.id}`,
            label: spec.label,
            hint: dockValue(spec.getHint, spec.hint ?? ""),
            iconPath: pathOf(spec),
            run: () => {
                if (!runs(record) || !dockAvailable(spec)) {
                    return;
                }

                // A page or panel shows under the menu, which closes; a sheet takes the menu's place, and back from it
                // is the menu again.
                if (spec.sheet === undefined && spec.keepMenu !== true) {
                    closeSheet();
                }

                activate(record, spec);
            },
        }));
}

/** A command's words are the person's own while it runs: PiP's can go to PiP as they are. */
const typedCommand = ({ slash, ...action }) => ({
    ...action,
    slash: slash && { ...slash, run: (arg) => withTyped(arg, () => slash.run(arg)) },
});

/**
 * The launcher's actions that extensions added, as launcher items. `id` names one for a person's own key, and `keys` is
 * the key its module asks for (`keys.js` decides who gets it). Where no module gives one, as in safe mode, the plain ones
 * (`work-recovery.js`).
 */
export function extensionLauncherItems() {
    const list = added("launcher");
    const given = new Set(list.map(({ record, spec }) => itemId(record, spec)));

    const items = list
        .filter(({ spec }) => dockAvailable(spec))
        .map(({ record, spec }) => ({
            ...typedCommand(launcherAction(record, spec, itemId(record, spec), activate)),
            detail: spec.detail ?? record.title,
            iconPath: pathOf(spec),
            keywords: Array.isArray(spec.keywords) ? spec.keywords.join(" ") : "",
            when: record.adds.panel.has(spec.id)
                ? () => canShowPanel(store.state) && !store.state.board && !store.state.page
                : () => keyFits(itemId(record, spec), drafts.get(store.state.conversationId)),
        }));

    return [...items, ...plainLauncherItems().filter(({ id }) => !given.has(id))];
}

// ─── Files and mentions ──────────────────────────────────────────────────────

/** A path's last extension, in lower case: "" for none, and for a dot file (`.env`). */
export function fileExtension(path) {
    const name = String(path).split(/[/\\]/).pop();
    const dot = name.lastIndexOf(".");

    return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** What a viewer gets of a file, made once for each answer of the server and line, so that its effects can depend on it. */
const shownFiles = new WeakMap();

function shownFile(file, line) {
    let shown = shownFiles.get(file);

    if (shown === undefined || shown.line !== (line ?? null)) {
        shown = Object.freeze({
            name: file.path.split(/[/\\]/).pop(),
            path: file.path,
            size: file.size ?? null,
            line: line ?? null,
            text: file.kind === "text" ? file.text : null,
            truncated: file.truncated === true,
        });
        shownFiles.set(file, shown);
    }

    return shown;
}

/**
 * The viewers that extensions offer for a file (what `actions.findFile` answered): `{ id, title, module, draw }`, where
 * `draw({ file, line, bytes }, original)` gives a node. A viewer of text is there only when the server read it as text.
 */
export function fileViewers(file) {
    const extension = fileExtension(file?.path ?? "");

    if (extension === "" || !["text", "image", "binary"].includes(file.kind)) {
        return [];
    }

    return added("fileViewer")
        .filter(
            ({ record, spec }) =>
                liveRecord(record) &&
                (spec.reads === "bytes" || file.kind === "text") &&
                spec.extensions.some((each) => each.toLowerCase() === extension),
        )
        .map(({ record, spec }) => {
            const current = () =>
                liveRecord(record) && record.adds.fileViewer.get(spec.id) === spec;

            const check = () => {
                if (!current()) {
                    throw new Error(`This version of ${spec.title} is not loaded`);
                }
            };

            return {
                id: itemId(record, spec),
                title: spec.title,
                module: record.title,
                draw: ({ file: shown, line, bytes }, original) =>
                    inPlaceOf(original, {
                        record,
                        spec,
                        current,
                        problem: "file-viewer",
                        name: spec.title,
                        reset: shown,
                        props: { file: shownFile(shown, line) },
                        asks: {
                            // The viewer can be replaced or taken away while the file comes: it then gets nothing.
                            async bytes() {
                                check();
                                const whole = await bytes();

                                check();

                                return whole;
                            },
                        },
                    }),
            };
        });
}

/** The most a source gives the @ list for one search, and the longest of each part. */
const MENTIONS_MAX = 3;
const MENTION_LABEL = 100;
const MENTION_HINT = 40;
const MENTION_TEXT = 2000;
const oneLine = (value) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");

function mentionItems(found) {
    const items = [];

    for (const each of Array.isArray(found) ? found : []) {
        const label = cutText(oneLine(each?.label), MENTION_LABEL);
        const text = oneLine(each?.text);

        // Half a link is worse than none: text that is too long goes, with its item.
        if (label !== "" && text !== "" && text.length <= MENTION_TEXT) {
            items.push({ label, hint: cutText(oneLine(each.hint), MENTION_HINT), text });
        }

        if (items.length === MENTIONS_MAX) {
            break;
        }
    }

    return items;
}

/**
 * The sources that extensions add to the @ list: `{ id, title, module, iconPath, search }`. `search(query, signal)` never
 * rejects, and answers `[]` at once when `signal` aborts, even when the module goes on.
 */
export function mentionSources() {
    return added("mention")
        .filter(({ record }) => liveRecord(record))
        .map(({ record, spec }) => ({
            id: itemId(record, spec),
            title: spec.title,
            module: record.title,
            iconPath: pathOf(spec),
            async search(query, signal) {
                const over = () =>
                    signal.aborted ||
                    !liveRecord(record) ||
                    record.adds.mention.get(spec.id) !== spec;

                if (over()) {
                    return [];
                }

                let stop;
                const aborted = new Promise((resolve) => {
                    stop = () => resolve([]);
                    signal.addEventListener("abort", stop, { once: true });
                });

                try {
                    const found = await Promise.race([
                        (async () => spec.search(String(query), Object.freeze({ signal })))(),
                        aborted,
                    ]);

                    return over() ? [] : mentionItems(found);
                } catch (error) {
                    if (!signal.aborted && !told.has(spec)) {
                        told.add(spec);
                        console.error(`${record.title}: mention ${spec.id} failed`, error);
                    }

                    return [];
                } finally {
                    signal.removeEventListener("abort", stop);
                }
            },
        }));
}

// ─── The session list ────────────────────────────────────────────────────────

/**
 * The most chips one module puts on a row (as many as Session tags allows a session; the row wraps them), the longest a
 * chip's text shows, and the most search words per session.
 */
const CHIPS_MAX = 10;
const CHIP_TEXT = 32;
const WORDS_MAX = 32;
const WORD_TEXT = 100;
/** The most filter buttons the search field holds, and the longest an action's label shows. */
const FILTERS_MAX = 3;
const ACTION_TEXT = 24;

/** What extensions see of a session: a frozen copy, made once for each version of the session the server sent. */
const infos = new WeakMap();

export function sessionInfo(session) {
    let info = infos.get(session);

    if (info === undefined) {
        info = Object.freeze({
            id: session.id,
            title: session.title ?? "New session",
            cwd: session.cwd,
            archived: Boolean(session.archived),
            updatedAt: session.updatedAt,
        });
        infos.set(session, info);
    }

    return info;
}

/**
 * Call a function a module gave the session list, as the list draws. One that throws stops its module, after this draw:
 * the list draws without it.
 */
function drawCall(record, run, session, fallback, name) {
    if (!liveRecord(record)) {
        return fallback;
    }

    try {
        const value = run(sessionInfo(session));

        if (value && typeof value.then === "function") {
            // These readers run during rendering. Consume a rejected promise too, before stopping the module.
            Promise.resolve(value).catch(() => {});

            throw new Error(`${name} must return its value directly, not a promise`);
        }

        return value;
    } catch (error) {
        queueMicrotask(() => liveRecord(record) && fail(record, error, "failed", "session-list"));

        return fallback;
    }
}

/** Text cut to `max` characters as a reader sees them, with "…". */
function cutText(text, max) {
    const characters = firstCharacters(text.trim(), max + 1);

    return characters.length > max
        ? `${characters.slice(0, max - 1).join("")}…`
        : characters.join("");
}

/** The module whose chips are a session's tags, which Appearance's Session details hides; other chips always show. */
const TAGS_MODULE = "session-tags";

/** Chips stay valid until the server replaces the session or a module changes its `sessionChips`. */
const cachedChips = new WeakMap();
let chipsRev = 0;

/**
 * The chips that extensions put on a session's row: `{ key, label, title, run, more }`, `run` only for one that does
 * something, `more` only for the "+N" that counts the chips past the limit, `tag` the whole words of a tag (or tags).
 */
export function sessionChips(session) {
    const revision = chipsRev;
    const cached = cachedChips.get(session);

    if (cached?.revision === revision) {
        return cached.chips;
    }

    const chips = added("sessionChips").flatMap(({ record, spec }) => {
        const chips = drawCall(record, spec.chips, session, [], "sessionChips.chips");

        if (!Array.isArray(chips)) {
            return [];
        }

        const valid = chips.filter(
            (chip) => typeof chip?.label === "string" && chip.label.trim() !== "",
        );
        const shown = valid.slice(0, CHIPS_MAX).map((chip, index) => ({
            key: `${record.module}:${spec.id}:${index}`,
            label: cutText(chip.label, CHIP_TEXT),
            tag: record.module === TAGS_MODULE ? chip.label.trim() : undefined,
            title: typeof chip.title === "string" ? chip.title : chip.label,
            run:
                typeof chip.run === "function"
                    ? () => activate(record, { id: spec.id, run: chip.run })
                    : undefined,
        }));

        // Chips past the limit are counted, so the row never looks complete when it is not.
        if (valid.length > CHIPS_MAX) {
            const hidden = valid.slice(CHIPS_MAX);
            const names = hidden.map((chip) => chip.label.trim()).join(", ");

            shown.push({
                key: `${record.module}:${spec.id}:more`,
                label: `+${hidden.length}`,
                title: names,
                tag: record.module === TAGS_MODULE ? names : undefined,
                run: undefined,
                more: true,
            });
        }

        return shown;
    });

    cachedChips.set(session, { revision, chips });

    return chips;
}

/** Words stay valid until the server replaces the session or a module changes its `sessionSearch`. */
const cachedWords = new WeakMap();
let wordsRev = 0;

/** The words that extensions give a session for the session list's search and the launcher's, lowercased. */
export function sessionWords(session) {
    const revision = wordsRev;
    const cached = cachedWords.get(session);

    if (cached?.revision === revision) {
        return cached.words;
    }

    const words = added("sessionSearch").flatMap(({ record, spec }) => {
        const words = drawCall(record, spec.words, session, [], "sessionSearch.words");

        return Array.isArray(words)
            ? words
                  .filter((word) => typeof word === "string" && word.trim() !== "")
                  .slice(0, WORDS_MAX)
                  .map((word) => word.trim().slice(0, WORD_TEXT).toLowerCase())
            : [];
    });

    cachedWords.set(session, { revision, words });

    return words;
}

/**
 * The actions extensions offer on sessions: `run(ids)` does the action on those sessions. `row` marks one that also
 * shows as a button on each row (`sessions.js`), with its icon, or the app's square of four when it gave none.
 */
export function sessionActions() {
    const steer = canSteer();

    return added("sessionAction")
        .filter(({ spec }) => steer || spec.access === "view")
        .map(({ record, spec }) => ({
            key: itemId(record, spec),
            label: cutText(spec.label, ACTION_TEXT),
            title: spec.label,
            module: record.title,
            row: spec.row === true,
            iconPath:
                spec.row === true || spec.icon !== undefined || spec.iconPath !== undefined
                    ? pathOf(spec)
                    : null,
            run: (ids) => {
                const sessions = Object.freeze([...ids]);

                activate(record, spec, spec.sheet === undefined ? sessions : { sessions }, true);
            },
        }));
}

/**
 * The filters extensions add beside the session search, the first few of them (the field keeps its room): a button
 * each, `on` while its `match` narrows the list.
 */
export function sessionFilters() {
    return added("sessionFilter")
        .slice(0, FILTERS_MAX)
        .map(({ record, spec }) => ({
            key: itemId(record, spec),
            title: spec.title,
            iconPath: pathOf(spec),
            badge: badgeFor(spec),
            on: typeof spec.match === "function",
            run: () => activate(record, spec, undefined, true),
        }));
}

/**
 * A person started a session with New in the session list: the filters that are on and have `started` get its id, so
 * that it meets them (Session tags gives it the chosen tags). One that fails says so in a notice.
 */
export function sessionStarted(id) {
    for (const { record, spec } of added("sessionFilter").slice(0, FILTERS_MAX)) {
        if (typeof spec.match === "function" && typeof spec.started === "function") {
            activate(record, { id: spec.id, run: spec.started }, id);
        }
    }
}

/** Whether every filter that is on keeps a session in the list; null while none is on. Only those with a button count. */
export function sessionFilterTest() {
    const on = added("sessionFilter")
        .slice(0, FILTERS_MAX)
        .filter(({ spec }) => typeof spec.match === "function");

    if (on.length === 0) {
        return null;
    }

    return (session) =>
        on.every(
            ({ record, spec }) =>
                drawCall(record, spec.match, session, true, "sessionFilter.match") === true,
        );
}

/** The longest a status item's text shows, in characters as a reader sees them: past it, cut with "…". */
const STATUS_TEXT = 40;
/** What each status item's text shows, worked out once for each version of it. */
const shownStatus = new WeakMap();

function statusText(spec) {
    let shown = shownStatus.get(spec);

    if (shown === undefined) {
        const cut = (text) => {
            const characters = firstCharacters(text.trim(), STATUS_TEXT + 1);

            return characters.length > STATUS_TEXT
                ? `${characters.slice(0, STATUS_TEXT - 1).join("")}…`
                : characters.join("");
        };

        shown = { text: cut(spec.text), short: spec.short === undefined ? "" : cut(spec.short) };
        shownStatus.set(spec, shown);
    }

    return shown;
}

/** A copy of what `pocket.arrange` was given, once it holds. */
function arrangementOf(slot, arrangement) {
    if (!Object.hasOwn(SLOTS, slot)) {
        throw new Error(
            `pocket.arrange: ${JSON.stringify(slot)} is not a slot: give one of ${Object.keys(SLOTS).join(", ")}`,
        );
    }

    if (typeof arrangement !== "object" || arrangement === null) {
        throw new Error("pocket.arrange: give it an object with hide or order");
    }

    const ids = (field) => {
        const value = arrangement[field];

        if (value === undefined) {
            return [];
        }

        if (!Array.isArray(value) || !value.every((each) => typeof each === "string")) {
            throw new Error(`pocket.arrange: ${field} is a list of item ids, such as "core:files"`);
        }

        return [...value];
    };

    return { hide: ids("hide"), order: ids("order") };
}

/** An extension's item's name in its slot. */
const itemId = (record, spec) => itemName(record, spec.id);

/** A number for each version of a spec: an update makes a new one, so what draws only on a change draws it again. */
const revisions = new WeakMap();
let lastRevision = 0;

function revisionOf(spec) {
    if (!revisions.has(spec)) {
        revisions.set(spec, ++lastRevision);
    }

    return revisions.get(spec);
}

/**
 * The status line's items that extensions added. One that opens or runs something is a button. A narrow line shows
 * each one's `short` form, after the cache goes and before the guard's word (`SHORTER`, status-line.js).
 */
function statusItems() {
    return added("status").map(({ record, spec }) => ({
        id: itemId(record, spec),
        label: spec.label ?? record.title,
        module: record.title,
        before: spec.before,
        after: spec.after,
        render: () => statusNode(record, spec),
        detail: () => spec.title ?? statusText(spec).text,
    }));
}

function statusNode(record, spec) {
    const { text, short } = statusText(spec);
    const acts = [...OPENS, "run"].some((field) => spec[field] !== undefined);
    const words =
        short === ""
            ? text
            : html`<span class="long">${text}</span><span class="short">${short}</span>`;
    const open = opened(record, spec);
    const toggles = spec.page !== undefined || spec.panel !== undefined;
    const toggle = () => (open ? closeOf(spec) : activate(record, spec));

    // One that acts is a button; a tap on it does not explain the line (status-line.js).
    return html`<${acts ? "button" : "span"}
        type=${acts ? "button" : undefined}
        class=${`ext-status ${spec.tone ?? ""} ${open ? "on" : ""}`}
        data-part="status-item"
        data-module=${record.module}
        title=${spec.title}
        aria-pressed=${toggles ? open : undefined}
        onClick=${acts ? toggle : undefined}
    >
        ${words}
    <//>`;
}

/** Buttons of the app's own modules that are in the menu until a person puts them in the top bar. */
const IN_MENU = new Set([
    "core:artifacts",
    "core:browser",
    "core:peeks",
    "core:subagents",
    "ext:design:design",
    "ext:session-tags:edit",
]);
const inMenu = (id) => (IN_MENU.has(id) ? { optional: true, note: "In the menu" } : {});

/**
 * The menu's rows for extensions' top bar buttons that are not in the bar: those that wait there for a person
 * (`IN_MENU`), and those without room (`barLeft`, from `pocket-topbar/fit.js`), but not one whose module has a row or a
 * tile of its own for it.
 */
export function topbarMenuItems() {
    const left = new Set(store.state.barLeft);
    const rows = added("menu").filter(({ spec }) => spec.group === "session");
    // What it does, as `activate` reads it: a page, a sheet, a panel, or a function.
    const does = (spec) => spec.page ?? spec.sheet ?? spec.panel ?? spec.run;
    const kind = (spec) => ["page", "sheet", "panel", "run"].find((each) => spec[each]);
    const same = (a, b) => kind(a) === kind(b) && does(a) === does(b);

    for (const { item, hidden } of arranged("topbar")) {
        if (item.optional && hidden) {
            left.add(item.id);
        }
    }

    return [...added("panel"), ...added("topbar")]
        .filter(
            ({ record, spec }) =>
                !spec.place && !record.adds.place.has(spec.id) && dockAvailable(spec),
        )
        .map(({ record, spec }) => ({
            record,
            spec,
            id: itemId(record, spec),
            action: spec.component === undefined ? spec : { panel: spec.id },
        }))
        .filter(
            ({ record, id, action }) =>
                left.has(id) &&
                !rows.some((row) => row.record === record && same(row.spec, action)),
        )
        .map(({ record, spec, id, action }) => ({
            key: `topbar:${id}`,
            label: spec.title,
            hint: String(badgeFor(spec)),
            iconPath: pathOf(spec),
            run: () => {
                if (action.sheet === undefined) {
                    closeSheet();
                }

                activate(record, action);
            },
        }));
}

/**
 * The top bar's items that extensions added: a button for each panel, which toggles it, and each `pocket.topbar`
 * action. On a phone, and without room in the pane, they go: the menu has them.
 */
function topbarItems() {
    return dockItems("topbar");
}

/** Slots cache their order, not their availability, active state or notification dot. */
function dockItems(slot) {
    const places = slot === "places";
    const rows = [
        ...added("panel"),
        ...added("topbar").filter(
            ({ record, spec }) => !places || (spec.place && !record.adds.place.has(spec.id)),
        ),
    ];

    return rows.map(({ record, spec }) => {
        const id = itemId(record, spec);
        const action = record.adds.panel.get(spec.id) === spec ? { panel: spec.id } : spec;
        const component = places ? spec.place : spec.button;
        const fallback = () =>
            places ? placeTile(record, spec, action) : topbarButton(record, spec, action);

        return {
            id,
            label: spec.title,
            module: record.title,
            order: itemOrder(id, slot),
            ...(!places && { ...inMenu(id), before: spec.before, after: spec.after }),
            available: () => liveRecord(record) && dockAvailable(spec),
            news: () => dockValue(spec.news, false),
            open: {
                path: pathOf(spec),
                label: spec.title,
                panel: action.panel,
                active: () => opened(record, action),
                run: () => liveRecord(record) && dockAvailable(spec) && activate(record, action),
            },
            render: () => {
                if (!component) {
                    return fallback();
                }

                const props = {
                    pocket: record.pocket,
                    active: action.run
                        ? selectedPanel()?.module === record.module
                        : opened(record, action),
                    open: () =>
                        liveRecord(record) && dockAvailable(spec) && activate(record, action),
                    close: () => liveRecord(record) && opened(record, action) && closeOf(action),
                };

                return html`<${Guard}
                    key=${`${record.url}#${componentId(component)}`}
                    name=${spec.title}
                    recover=${fallback}
                    onError=${(error) => liveRecord(record) && report(record, "panel", error)}
                >
                    <${Drawn} component=${component} props=${props} />
                <//>`;
            },
        };
    });
}

function topbarButton(record, spec, action) {
    const on = opened(record, action);
    const toggles = action.page !== undefined || action.panel !== undefined;
    const badge = badgeFor(spec);

    return html`<button
        class=${`icon-button badge-host top-toggle ext-top-button ${on ? "on" : ""}`}
        data-module=${record.module}
        data-item=${itemId(record, spec)}
        aria-label=${badge === "" ? spec.title : `${spec.title}, ${badge}`}
        aria-pressed=${toggles ? on : undefined}
        title=${spec.title}
        onClick=${() => (on ? closeOf(action) : activate(record, action))}
    >
        <${Icon} path=${pathOf(spec)} size=${18} />
        ${badge !== "" && html`<span class="badge">${badge}</span>`}
    </button>`;
}

/** A default tile for every panel; a top bar action can supply a place as well, and `pocket.place` adds only a tile. */
function placeItems() {
    return [...dockItems("places"), ...controls("place").map(ownPlace)];
}

function ownPlace({ record, spec, id }) {
    const available = () => runs(record) && dockAvailable(spec);

    return {
        id,
        label: spec.title,
        module: moduleTitle(record),
        order: itemOrder(id, "places"),
        available,
        news: () => dockValue(spec.news, false),
        render: () => html`<${PlaceTile}
            place=${{
                id: id.replace(/^core:/, ""),
                label: spec.title,
                iconPath: pathOf(spec),
                badge: liveBadge(spec),
                dot: dockValue(spec.news, false),
                dotLabel: spec.newsLabel ?? "something new",
                on: spec.pressed === undefined ? undefined : dockValue(spec.pressed, false),
                run: () => {
                    if (available()) {
                        if (spec.sheet === undefined && spec.keepMenu !== true) {
                            closeSheet();
                        }

                        activate(record, spec);
                    }
                },
            }}
        />`,
    };
}

function placeTile(record, spec, action) {
    return html`<${PlaceTile}
        place=${{
            id: itemId(record, spec),
            label: spec.title,
            iconPath: pathOf(spec),
            badge: badgeFor(spec),
            on: opened(record, action),
            run: () => activate(record, action),
        }}
    />`;
}

/** The buttons that extensions added to the message box's row, after the app's own on its left. In a box up to 480px wide
they fold into its ⋯ button (`fold`, `more`: `composer-more.js`). */
function composerItems() {
    return added("composerButton").map(({ record, spec }) => {
        const id = itemId(record, spec);
        const here = () => liveRecord(record) && dockAvailable(spec);
        const on = () =>
            spec.pressed === undefined ? opened(record, spec) : dockValue(spec.pressed, false);

        const run = () => here() && (opened(record, spec) ? closeOf(spec) : activate(record, spec));

        const plain = () => {
            const badge = badgeFor(spec);

            return html`<button
                class=${`icon-button badge-host ext-composer-button ${on() ? "on" : ""}`}
                data-part="composer-button"
                data-module=${record.module}
                aria-label=${badge === "" ? spec.title : `${spec.title}, ${badge}`}
                aria-pressed=${spec.pressed && on()}
                title=${spec.title}
                onMouseDown=${(event) => event.preventDefault()}
                onClick=${run}
            >
                <${Icon} path=${pathOf(spec)} size=${17} />
                ${badge !== "" && html`<span class="badge">${badge}</span>`}
            </button>`;
        };

        return {
            id,
            label: spec.title,
            module: record.title,
            order: itemOrder(id, "composer"),
            before: spec.before,
            after: spec.after,
            // Layout lists it for as long as its module runs; the row has it where it is available.
            shown: here,
            // In a box up to 480px wide, in the row's ⋯ menu (`composer-more.js`).
            fold: 1,
            more: () =>
                here() && {
                    name: spec.title,
                    iconPath: pathOf(spec),
                    toggle: spec.pressed !== undefined,
                    on: on(),
                    badge: badgeFor(spec),
                    run,
                },
            render: () =>
                spec.button
                    ? html`<${Guard}
                          key=${`${record.url}#${componentId(spec.button)}`}
                          name=${spec.title}
                          recover=${plain}
                          onError=${(error) => liveRecord(record) && report(record, "panel", error)}
                      >
                          <${Drawn}
                              component=${spec.button}
                              props=${{ pocket: record.pocket, active: on(), open: run, close: run }}
                          />
                      <//>`
                    : plain(),
        };
    });
}

/**
 * The actions that extensions added under Pi's answers, before More. Each gets the answer as `{ id, text,
 * conversationId }`: its run as an argument, its sheet as the prop `reply`.
 */
function replyItems() {
    return added("replyAction").map(({ record, spec }) => ({
        id: itemId(record, spec),
        revision: `@${revisionOf(spec)}`,
        label: spec.label,
        module: record.title,
        before: spec.before,
        after: spec.after,
        render: ({ entry, text }) => {
            const reply = Object.freeze({
                id: String(entry.id),
                text,
                conversationId: store.state.conversationId,
            });

            return html`<button
                class="answer-tool ext-reply-action"
                data-module=${record.module}
                onClick=${() =>
                    spec.sheet === undefined
                        ? activate(record, spec, reply)
                        : activate(record, spec, { reply })}
            >
                ${
                    (spec.icon !== undefined || spec.iconPath !== undefined) &&
                    html`<${Icon} path=${pathOf(spec)} size=${12} />`
                }
                ${spec.label}
            </button>`;
        },
    }));
}

const sources = {
    rail: () =>
        // Cache the registration, never an open flag, a badge or a session-specific handler.
        controls("rail").map((entry) => ({
            id: entry.id,
            label: entry.spec.title,
            module: moduleTitle(entry.record),
            order: itemOrder(entry.id, "rail"),
            available: () => railAvailable(entry),
            ...railDrawing(entry),
        })),
    status: statusItems,
    topbar: topbarItems,
    places: placeItems,
    composer: () => (safeMode() ? plainComposerItems() : composerItems()),
    reply: replyItems,
};

fromExtensions(
    (slot) => sources[slot]?.() ?? [],
    (slot) =>
        order
            .map((module) => modules.get(module))
            .filter((record) => liveRecord(record) && record.arrangements.has(slot))
            .map((record) => ({ title: record.title, ...record.arrangements.get(slot) })),
);

/**
 * Something an extension draws, which may fail: it says so in its place, and the rest of the app goes on. Whatever was
 * thrown (an empty string, nothing at all) counts.
 */
class Boundary extends Component {
    state = { failed: false, message: "", reset: this.props.reset };

    // A Guard with `reset` tries again when it changes; one with a `fallback` shows it under the failure.
    static getDerivedStateFromProps({ reset }, state) {
        return reset === state.reset ? null : { failed: false, message: "", reset };
    }

    componentDidCatch(error) {
        console.error(`${this.props.name} failed`, error);
        this.setState({ failed: true, message: reason(error) });
        this.props.onError?.(error);
    }

    render({ children, name, fallback, recover }, { failed, message }) {
        if (failed && recover) {
            return recover();
        }

        return failed
            ? html`<div class="error-box">${name} failed: ${message}</div>
                  ${fallback}`
            : children;
    }
}

/**
 * A Boundary under which even a thrown `null` is caught (below), at a cost for each component in it. A place's default
 * draws in a plain one: with the app's own screens as defaults, a Guard would cover the whole app.
 */
class Guard extends Boundary {
    constructor(props) {
        super(props);
        guards++;
    }

    componentWillUnmount() {
        guards--;
    }
}

/** What a module added whose failure was said: once for each version of it. */
const told = new WeakSet();

/** A module's component in a place of the app's own: the functions it gets stay the same, and call the newest ones. */
function InPlace({ record, component, props, asks, original }) {
    const latest = useRef(null);

    latest.current = { asks, original };

    const stable = useMemo(
        () => ({
            pocket: record.pocket,
            BuiltIn: () => latest.current.original(),
            ...Object.fromEntries(
                Object.keys(asks).map((name) => [name, () => latest.current.asks[name]()]),
            ),
        }),
        [record],
    );

    return h(component, { ...props, ...stable });
}

/**
 * What a module draws in the place of `original()`, which its `BuiltIn` draws, and which shows when it fails, with a
 * notice, or when it was replaced or taken away since (`current`). It gets `props`, and the functions `asks`. It draws
 * again after a failure when `reset` changes.
 */
function inPlaceOf(
    original,
    {
        record,
        spec,
        current,
        problem,
        name,
        reset,
        props,
        asks,
        using = " Using the built-in view.",
    },
) {
    if (!current()) {
        return original();
    }

    const failed = (error) =>
        queueMicrotask(() => {
            if (!told.has(spec)) {
                told.add(spec);
                report(record, problem, error);
                noticeFrom(
                    record,
                    "error",
                    `${record.title}: ${name} failed: ${reason(error)}.${using}`,
                );
            }
        });

    return html`<${Guard}
        key=${`${record.url}#${revisionOf(spec)}`}
        name=${name}
        reset=${reset}
        recover=${original}
        onError=${failed}
    >
        <${InPlace}
            record=${record}
            component=${spec.component}
            props=${props}
            asks=${asks}
            original=${original}
        />
    <//>`;
}

/** Only tool cards have a choice per key here. File viewers keep their own picker and their old storage keys. */
function toolViewSlots(module) {
    const slots = {};
    const point = points.definition(TOOL_POINT);

    if (point?.spec.mode === "keyed") {
        for (const { record, spec } of drawingsOf(TOOL_POINT)) {
            if (record.module === module) {
                for (const key of keysOf(spec)) {
                    slots[`${TOOL_POINT}/${key}`] = `${point.spec.title}: ${key}`;
                }
            }
        }
    }

    return slots;
}

/** Drawings offered by this module, including core slots that opt in. Never actions or paired controls. */
export function childViewSlots(module) {
    const slots = toolViewSlots(module);

    for (const { point } of readyRecord(module)?.adds.contribution.values() ?? []) {
        const definition = points.definition(point);

        if (
            definition?.spec.mode === "slot" &&
            !definition.spec.runs &&
            (definition.record || definition.spec.selectable === true)
        ) {
            slots[point] = definition.spec.title;
        }
    }

    return slots;
}

const openViewChoices = (slot) => openSheet({ type: "appearance", tab: "layout", area: slot });
const viewOf = (record, spec, point = spec.point) => ({
    id: contributionId(record.module, spec.id),
    key: `view:${revisionOf(spec)}`,
    pocket: record.pocket,
    point,
    component: spec.component,
    spec,
});

/** Whether a contribution can draw in its point: one of the app's, or a module's that takes it. */
const stands = (record, spec) =>
    Object.hasOwn(VIEW_SLOTS, spec.point) || points.takes(spec.point, record, spec);

/** A contribution by the id that choices and defaults have. */
function findView(id) {
    const colon = id.indexOf(":", 4);
    const record = readyRecord(id.slice(4, colon));
    const spec = record?.adds.contribution.get(id.slice(colon + 1));

    if (spec && stands(record, spec)) {
        return viewOf(record, spec);
    }
}

/**
 * What draws in a place when the person chose nothing: the component its definition has, the contribution that names,
 * or in one of the app's places what Pi Pocket ships there.
 */
function defaultOf(name) {
    const { record, spec } = points.definition(name) ?? {};
    let id = spec?.default;

    if (typeof id === "function") {
        return {
            id: name,
            key: `point:${revisionOf(spec)}`,
            pocket: record.pocket,
            point: name,
            component: id,
            spec,
        };
    }

    // The app's own place: only a module that comes with Pi Pocket.
    if (record === undefined && Object.hasOwn(DEFAULTS, name)) {
        id = DEFAULTS[name];

        if (!modules.get(id.split(":")[1])?.shipped) {
            return undefined;
        }
    }

    const view = id && findView(id);

    return view && view.point === name ? view : undefined;
}

setViewSource({
    Guard,
    Boundary,
    list: (slot) =>
        added("contribution")
            .filter(
                ({ record, spec }) =>
                    record.status === "ready" && spec.point === slot && stands(record, spec),
            )
            .map(({ record, spec }) => viewOf(record, spec)),
    // A transcript asks once per visible row. Look up the one provider, not a list of all modules.
    find: findView,
    standard: defaultOf,
    keyed(slot, failed) {
        if (!slot.startsWith(`${TOOL_POINT}/`)) {
            return null;
        }

        const point = points.definition(TOOL_POINT);

        if (point?.spec.mode !== "keyed") {
            return { options: [] };
        }

        const cards = toolCards(
            drawingsOf(TOOL_POINT),
            slot.slice(TOOL_POINT.length + 1),
            point.record,
            viewChoice(slot),
            viewChoice(`${TOOL_POINT}/*`),
            failed,
        );
        const view = (entry) => entry && viewOf(entry.record, entry.spec, slot);

        return {
            get options() {
                return cards.options.map(view);
            },
            chosen: view(cards.chosen),
            standard: view(cards.standard),
        };
    },
    drawings(point, tool) {
        if (points.definition(point)?.spec.mode !== "list") {
            return [];
        }

        return drawingsOf(point)
            .filter(({ spec }) => {
                const keys = keysOf(spec);

                return keys.length === 0 || keys.includes("*") || keys.includes(tool);
            })
            .map(({ record, spec }) => ({
                ...viewOf(record, spec),
                data: dataOf(spec),
                ownsTool: record.tools?.includes(tool) === true,
            }));
    },
    failed({ spec, pocket, point }, error) {
        // One failure restores all instances of this view, not the module's other drawings.
        redraw();
        queueMicrotask(() => {
            const record = modules.get(pocket.module);
            // A point's own default is part of its definition.
            const current =
                record?.adds.contribution.get(spec.id) === spec ||
                record?.adds.point.get(spec.id) === spec;

            if (current) {
                const own = Object.hasOwn(VIEW_SLOTS, point);

                report(record, "view", error, point);
                noticeFrom(
                    record,
                    "error",
                    own
                        ? `${spec.title} failed: ${reason(error)}. Using the built-in ${VIEW_SLOTS[point]}. Tap to choose a view.`
                        : `${spec.title} failed: ${reason(error)}`,
                    own ? () => openViewChoices(point) : undefined,
                );
            }
        });
    },
});

// The app asks one of its own points to run: the person's choice, else what Pi Pocket ships.
setPointRunner((name, input) => {
    // Use the same resolved provider as the point's metadata, including an action paired with a selected view.
    const id = viewId(name);
    const view = id && findView(id);

    if (!view) {
        return false;
    }

    activate(modules.get(view.pocket.module), { id: view.spec.id, run: view.spec.run }, input);

    return true;
});

/** Each slot's component, one for the page's life, so that a new version of a module mounts none of its neighbors again. */
const slotComponents = new Map();

function slotComponent(name) {
    if (!slotComponents.has(name)) {
        slotComponents.set(name, ({ fallback = null, ...props }) =>
            renderView(
                name,
                () => fallback,
                () => ({ props }),
            ),
        );
    }

    return slotComponents.get(name);
}

/** What other modules get of a contribution to a list or a keyed point, made once for each version of it. */
const pointEntries = new WeakMap();

function pointEntry({ record, spec }) {
    if (!pointEntries.has(spec)) {
        const current = () => contributed(record, spec);
        const { component, run } = spec;

        pointEntries.set(
            spec,
            Object.freeze({
                id: contributionId(record.module, spec.id),
                module: record.module,
                title: spec.title,
                data: dataOf(spec),
                ...(run && {
                    run: (input) => {
                        if (current()) {
                            activate(record, { id: spec.id, run }, input);
                        }
                    },
                }),
                ...(component && {
                    Component: ({ fallback = null, ...props }) =>
                        inPlaceOf(() => fallback, {
                            record,
                            spec,
                            current,
                            problem: "view",
                            name: spec.title,
                            using: "",
                            props: { ...props, slot: spec.point },
                            asks: {},
                        }),
                }),
            }),
        );
    }

    return pointEntries.get(spec);
}

/** What a keyed point holds: the person's choice for a key, else its own module's. Only that module saves a choice. */
function keyedPoint(name, owner, asker) {
    const choiceOf = (key) => `${CHOICES[name] ?? `${name}/`}${key}`;
    const all = (key) => points.entries(name, String(key));

    return Object.freeze({
        get(key) {
            if (name === TOOL_POINT) {
                const id = viewId(choiceOf(key));
                const entry = drawingsOf(name).find(
                    ({ record, spec }) => contributionId(record.module, spec.id) === id,
                );

                return entry ? pointEntry(entry).Component : null;
            }

            const found = all(key);
            const id = viewChoice(choiceOf(key));
            const entry =
                found.find(({ record, spec }) => contributionId(record.module, spec.id) === id) ??
                found.find(({ record }) => record === owner);

            return entry ? pointEntry(entry).Component : null;
        },
        all: (key) => Object.freeze(all(key).map(pointEntry)),
        ...(asker === owner && {
            choose(key, id) {
                tick(asker);

                if (!liveRecord(asker)) {
                    return;
                }

                if (
                    id !== null &&
                    !all(key).some(
                        ({ record, spec }) => contributionId(record.module, spec.id) === id,
                    )
                ) {
                    throw new Error(`choose: ${String(id)} is not one of ${name} for ${key}`);
                }

                setViewChoice(choiceOf(key), id);
            },
        }),
    });
}

/** `pocket.usePoint`: what a point holds now, drawing its component again when that changes. Null when it is not there. */
function usePoint(record, name) {
    const [, again] = useReducer((n) => n + 1, 0);
    const shown = store.state.extensionsRev;

    useLayoutEffect(() => {
        let seen = shown;

        const look = ({ extensionsRev }) => {
            if (extensionsRev !== seen) {
                seen = extensionsRev;
                again();
            }
        };

        // It can have changed between the draw and now.
        look(store.state);

        return store.subscribe(look);
    }, []);

    if (!isPointName(name)) {
        throw new Error("pocket.usePoint: name a point: <module>.<id>");
    }

    const point = points.definition(name);

    if (!point || point.spec.runs) {
        return null;
    }

    if (point.spec.mode === "slot") {
        return slotComponent(name);
    }

    return point.spec.mode === "list"
        ? Object.freeze(points.entries(name).map(pointEntry))
        : keyedPoint(name, point.record, record);
}

// Preact reads `.then` of whatever a component throws while it draws, to tell a pause from a failure, so a thrown `null`
// or `undefined` breaks Preact itself, past every boundary (and, from a component that drew again alone, out of its
// queue, which then drops what else waited to draw). So under a Guard, what Preact calls of a component while it draws
// turns those into an Error first: its render and the lifecycle methods called with it, its class's
// getDerivedStateFromProps, and the effects hooks run before it draws again. Checked again each time it draws, so a
// method it replaces is covered too. A method given by a getter is left as it is, and so is a class's constructor, which
// Preact calls only when its parent draws: what that throws stays under the Guard, in Preact's own words.
//
// Preact's hooks (`_diff`, `_render`) and a vnode's component and parent go by these short names in its build, as
// preact/hooks uses them; the app's own components are left as they are. Should the names change, this does nothing,
// and `Drawn` still keeps such a failure under the Guard, in Preact's own words.
const DIFF_HOOK = "__b";
const RENDER_HOOK = "__r";
const COMPONENT = "__c";
const PARENT = "__";
const NO_REASON = "it gave no reason";
/** What Preact calls of a component while it draws, besides its class's getDerivedStateFromProps. */
const DRAWING = [
    "render",
    "componentWillMount",
    "componentWillReceiveProps",
    "shouldComponentUpdate",
    "componentWillUpdate",
    "getChildContext",
    "getSnapshotBeforeUpdate",
];
/** The wrappers made here, so none is wrapped again. */
const wrappers = new WeakSet();
/** Each component instance, and each class, once known: whether it draws under a Guard. */
const guardedComponents = new WeakMap();
const guardedClasses = new WeakSet();
/** The instances whose inherited methods were checked too, at their first draw: after it, only their own change. */
const scanned = new WeakSet();
/** How many Guards there are: with none, nothing draws under one, and no vnode's parents need a look. */
let guards = 0;
/** The instance whose own methods were checked as its vnode began to draw, so not again right before it draws. */
let checkedNow = null;

/** `run`, but what it throws is never `null` or `undefined`. */
function throwsSomething(run) {
    const wrapped = function (...args) {
        try {
            return run.apply(this, args);
        } catch (error) {
            throw error ?? new Error(NO_REASON);
        }
    };

    wrappers.add(wrapped);

    return wrapped;
}

/**
 * Wrap the methods `names` of `target`, its own, or inherited too, where they are plain functions that can be
 * replaced.
 */
function wrapMethods(target, names, inherited = true) {
    for (const name of names) {
        let owner = target;
        let found = Object.getOwnPropertyDescriptor(owner, name);

        while (found === undefined && inherited) {
            owner = Object.getPrototypeOf(owner);

            if (owner === null || owner === Object.prototype) {
                break;
            }

            found = Object.getOwnPropertyDescriptor(owner, name);
        }

        // None; a getter (left as it is); or one wrapped already.
        if (found === undefined || !("value" in found)) {
            continue;
        }

        if (typeof found.value !== "function" || wrappers.has(found.value)) {
            continue;
        }

        try {
            Object.defineProperty(target, name, {
                value: throwsSomething(found.value),
                writable: true,
                configurable: true,
                enumerable: owner === target ? found.enumerable : false,
            });
        } catch {
            // Frozen, or a property that cannot change: left as it is.
        }
    }
}

const isClass = (type) =>
    typeof type === "function" && typeof type.prototype?.render === "function";

/** Whether a vnode draws under a Guard (not counting a Guard itself). */
function underGuard(vnode) {
    if (guards === 0) {
        return false;
    }

    for (let above = vnode?.[PARENT]; above; above = above[PARENT]) {
        if (above.type === Guard) {
            return true;
        }
    }

    return false;
}

/** Whether a component instance draws under a Guard, worked out once. */
function guarded(component, vnode) {
    if (typeof component !== "object" || component === null) {
        return false;
    }

    let inside = guardedComponents.get(component);

    if (inside === undefined) {
        inside = underGuard(vnode);
        guardedComponents.set(component, inside);
    }

    return inside;
}

/** A class drawn under a Guard: its methods, and its getDerivedStateFromProps, before any of its instances draws. */
function guardClass(type) {
    if (guardedClasses.has(type)) {
        return;
    }

    guardedClasses.add(type);
    wrapMethods(type.prototype, DRAWING);
    wrapMethods(type, ["getDerivedStateFromProps"]);
}

const beforeDiff = options[DIFF_HOOK];
const beforeRender = options[RENDER_HOOK];

// Before a vnode draws: a class under a Guard is guarded before its first instance is made, and its
// getDerivedStateFromProps again if it was replaced since; a component drawing again alone (its own state changed) has
// the methods it may have replaced since wrapped again.
options[DIFF_HOOK] = (vnode) => {
    if (typeof beforeDiff === "function") {
        beforeDiff(vnode);
    }

    checkedNow = null;

    const type = vnode?.type;

    if (isClass(type)) {
        if (guardedClasses.has(type)) {
            wrapMethods(type, ["getDerivedStateFromProps"]);
        } else if (underGuard(vnode)) {
            guardClass(type);
        }
    }

    const component = vnode?.[COMPONENT];

    if (component && guardedComponents.get(component) === true) {
        wrapMethods(component, DRAWING, false);
        checkedNow = component;
    }
};

// Right before a component draws: its methods, and the effects hooks run first when it draws again before they ran.
options[RENDER_HOOK] = (vnode) => {
    const component = vnode?.[COMPONENT];

    if (!guarded(component, vnode)) {
        if (typeof beforeRender === "function") {
            beforeRender(vnode);
        }

        return;
    }

    if (checkedNow !== component) {
        wrapMethods(component, DRAWING, !scanned.has(component));
        scanned.add(component);
    }

    checkedNow = null;

    if (isClass(component.constructor)) {
        guardClass(component.constructor);
    }

    if (typeof beforeRender === "function") {
        try {
            beforeRender(vnode);
        } catch (error) {
            throw error ?? new Error(NO_REASON);
        }
    }
};

/** Between the Guard and an extension's component: what goes wrong in it, however Preact takes it, stays under the Guard. */
function Drawn({ component, props }) {
    return h(component, props);
}

/** A fence's component in a Guard that shows its source if it fails, and tries again when the source changes. */
const framedFences = new WeakMap();

function framedFence(spec) {
    if (!framedFences.has(spec.component)) {
        const Framed = (props) =>
            html`<${Guard}
                name=${`Fence ${spec.id}`}
                reset=${props.source}
                fallback=${html`<pre data-lang=${props.lang}><code>${props.source}</code></pre>`}
            >
                <${Drawn} component=${spec.component} props=${props} />
            <//>`;

        framedFences.set(spec.component, Framed);
    }

    return framedFences.get(spec.component);
}

/** Each extension component's number, for its Guard's key: a new component starts with a new Guard. */
const componentIds = new WeakMap();
let nextComponentId = 1;

function componentId(component) {
    if (!componentIds.has(component)) {
        componentIds.set(component, nextComponentId++);
    }

    return componentIds.get(component);
}

/** What a page or sheet shows: its component once its module is ready, else why not. */
function Body({ kind, record, spec, title, props, close, recover }) {
    if (record === undefined) {
        return html`<p class="muted">This extension is off.</p>`;
    }

    if (record.status === "failed") {
        return html`<div class="error-box">
            ${record.title} ${record.how ?? "failed to load"} in this browser: ${record.error}
        </div>`;
    }

    if (spec === undefined) {
        return record.status === "ready"
            ? html`<p class="muted">${record.title} no longer has this.</p>`
            : html`<${Loader} label=${`Loading ${title}`} />`;
    }

    // A Guard that caught a failure stays with it until its component changes (the page added again, or updated).
    return html`<${Guard}
        key=${`${record.url}#${componentId(spec.component)}`}
        name=${title}
        recover=${recover}
        onError=${(error) => liveRecord(record) && report(record, kind, error)}
    >
        <${Drawn}
            component=${spec.component}
            props=${{ ...props, pocket: record.pocket, close }}
        />
    <//>`;
}

/** An extension's page in the conversation's place: its title, a close button, and what it draws. */
export function ExtensionPage() {
    const target = store.state.page;
    const record = modules.get(target?.module);
    const spec = record?.adds.page.get(target?.id);
    const title = spec?.title ?? record?.title ?? "Extension";
    // A page that keeps Esc for itself (`escape: false`): read as the key comes, as it may change.
    const keepsEscape = useRef(false);
    const close = useMemo(() => pageCloser(record, target?.id), [record, target?.id]);

    keepsEscape.current = spec?.escape === false;
    useBack(true, closePage);

    // Esc closes it, as it does the subagents board, unless something over it takes Esc first, or the page keeps Esc.
    // Heard before the others (capturing): a sheet over it closes on the same key, and would be gone by the time this
    // heard it. Not while a character is being composed (an input method's Esc cancels that).
    useEffect(() => {
        const onKey = (event) => {
            const { sheet, launcher, pipOpen } = store.state;

            if (
                event.key === "Escape" &&
                !event.isComposing &&
                event.keyCode !== 229 &&
                !event.defaultPrevented &&
                !sheet &&
                !launcher &&
                !pipOpen &&
                !keepsEscape.current
            ) {
                event.preventDefault();
                closePage();
            }
        };

        addEventListener("keydown", onKey, true);

        return () => removeEventListener("keydown", onKey, true);
    }, []);

    // A page that keeps sideways swipes (`swipe: false`) starts no swipe back anywhere on it (`gestures.js`).
    return html`<section
        class="ext-page"
        data-part="extension-page"
        aria-label=${title}
        data-module=${target?.module}
        data-no-swipe=${spec?.swipe === false ? "" : undefined}
    >
        <header class="board-head">
            <div class="board-title">
                <h2>${title}</h2>
                ${
                    record &&
                    record.title !== title &&
                    html`<div class="board-sub">${record.title}</div>`
                }
            </div>
            <button
                class="icon-button"
                title="Back to the conversation (Esc)"
                aria-label="Close"
                onClick=${closePage}
            >
                <${Icon} name="close" />
            </button>
        </header>
        <div class="ext-page-body">
            <${Body}
                kind="page"
                record=${record}
                spec=${spec}
                title=${title}
                props=${{}}
                close=${close}
            />
        </div>
    </section>`;
}

/** An extension's sheet (`{ type: "ext", module, sheetId, props }`). */
export function ExtensionSheet({ sheet }) {
    const record = modules.get(sheet.module);
    const spec = record?.adds.sheet.get(sheet.sheetId);
    const title = spec?.title ?? record?.title ?? "Extension";
    const close = useMemo(() => sheetCloser(record, sheet.sheetId), [record, sheet.sheetId]);

    return html`<${Sheet}
        title=${title}
        onClose=${closeSheet}
        wide=${spec?.wide === true}
        size=${spec?.size}
    >
        <${Body}
            kind="sheet"
            record=${record}
            spec=${spec}
            title=${title}
            props=${sheet.props ?? {}}
            close=${close}
        />
    <//>`;
}

/**
 * An extension's panel (`store.state.extPanel`): beside the conversation on wide screens, where the Browser and Files
 * panels dock, with its title and a close button; elsewhere a screen pushed over the conversation, with a way back,
 * which back closes too. `leaving`: it slides away (`PanelHost`, app.js).
 */
export function ExtensionPanel({ leaving = false }) {
    // While it slides away, what it showed: the store no longer names it.
    const selected = selectedPanel();
    const last = useRef(selected);

    if (selected && !leaving) {
        last.current = selected;
    }

    const target = last.current;
    const record = modules.get(target?.module);
    const spec = record?.adds.panel.get(target?.id);
    const title = spec?.title ?? record?.title ?? "Extension";
    const close = useMemo(() => panelCloser(record, target?.id), [record, target?.id]);
    const beside = panelsBeside();

    if (!dockAvailable(spec) || (leaving && !spec)) {
        return null;
    }

    const frame = { record, spec, target, title, beside, leaving };
    const own = spec?.frame === "own";
    const recover = () => html`<${PanelFrame} ...${frame}>
        <div class="error-box">${title} failed to open.</div>
    <//>`;
    const body = html`<${Body}
        kind="panel"
        record=${record}
        spec=${spec}
        title=${title}
        props=${{ beside, leaving }}
        close=${close}
        recover=${own ? recover : undefined}
    />`;

    return own ? body : html`<${PanelFrame} ...${frame}>${body}<//>`;
}

/** Even a broken custom frame needs a close button and Back. The host draws these outside its guard. */
function PanelFrame({ record, spec, target, title, beside, leaving, children }) {
    useBack(!beside && !leaving, closeExtPanel);

    return html`<section
        class=${`ext-panel window ${spec?.wide === true ? "wide" : ""} ${leaving ? "leaving" : ""}`}
        data-part="extension-panel"
        data-module=${target?.module}
        data-state=${leaving ? "closing" : undefined}
        role=${beside ? undefined : "dialog"}
        aria-modal=${beside ? undefined : "true"}
        aria-label=${title}
        tabindex="-1"
        inert=${leaving}
    >
        <header class="ext-panel-bar">
            ${
                !beside &&
                html`<button
                    class="icon-button ext-panel-back"
                    type="button"
                    aria-label="Back to the conversation"
                    title="Back"
                    onClick=${closeExtPanel}
                >
                    <${Icon} name="back" size=${22} />
                </button>`
            }
            <div class="ext-panel-title">
                <h2>${title}</h2>
                ${
                    record &&
                    record.title !== title &&
                    html`<div class="ext-panel-sub">${record.title}</div>`
                }
            </div>
            ${
                beside &&
                html`<button
                    class="icon-button"
                    type="button"
                    aria-label=${`Close ${title}`}
                    title="Close"
                    onClick=${closeExtPanel}
                >
                    <${Icon} name="close" size=${17} />
                </button>`
            }
        </header>
        <div class="ext-panel-body">${children}</div>
    </section>`;
}
