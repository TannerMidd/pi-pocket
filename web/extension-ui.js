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
import { changingAccount } from "./api-client.js";
import { useBack } from "./back.js";
import { prepareService, resolveVersion, serviceProblem } from "./service-versions.js";
import { pageLinks } from "./page-links.js";
import { parseActionKey, parseKeys, setBoxKeys } from "./box-keys.js";
import { describersChanged, setCallDescriber, setCallView } from "./calls.js";
import { jumpToEntry } from "./chat.js";
import {
    COMMAND_SCREEN,
    COMMAND_TITLE,
    launcherCommand,
    readCommandPieces,
} from "./command-bindings.js";
import { commandRow } from "./command-open.js";
import {
    modulePresentationMode,
    PRESENTATION_MODES,
    setPresentationMode,
} from "./entry-presentation.js";
import { highlightLines } from "./highlight.js";
import { markdownChanged, setFences, setMath } from "./markdown-ext.js";
import { Confirm } from "./model-confirm.js";
import {
    acceptedData,
    checkContribution,
    checkLayer,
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
    replaceServices,
    serviceOf,
    setPointRunner,
    toolCards,
    versionProblem,
    withdraw,
} from "./points.js";
import "./artifact-frame.js";
import "./session-service.js";
import { plainControls, plainLauncherItems } from "./work-recovery.js";
import "./work-service.js";
import {
    ADAPTERS,
    CHOICES,
    DEFAULTS,
    isDefaultFence,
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
import { readArgs, readContract, readScreen } from "./screen-contract.js";
import { listRow, screenBody, ScreenRow } from "./screen-view.js";
import { draftOpening, ownedDock, ScreenDraft } from "./screen-draft.js";
import {
    behaviorSlot,
    CORE_SCREENS,
    layerOf,
    layerSlot,
    rowNames,
    screenAddress,
    screenSlot as slotOf,
    screenSlots,
    screenTarget,
    separateProviders,
} from "./screens.js";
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
import { recordsReady, useRecordQuery, watchRecords } from "./record-live.js";
import { watchQuery as watchRecordQuery } from "./record-watch.js";
import { DEPTH } from "./depth-flags.js";
import { HtmlPreview } from "./rich.js";
import { setSpeeches } from "./speech.js";
import { dictateInSession, setDictations } from "./voice.js";
import { arranged, fromExtensions, SLOTS, slotsChanged } from "./slots.js";
import { setCallSummary } from "./turns.js";
import { withRailPress } from "./assistant-hold.js";
import { createPocketData } from "./data-watch.js";
import { setChoiceLookup, setViewChoice, viewChoice, viewChoices } from "./view-choices.js";
import {
    LAYOUT_VIEWS,
    renderView,
    setViewSource,
    VIEW_SLOTS,
    viewId,
    viewOptions,
} from "./views.js";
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
    ResetView,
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
    "layer",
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
const RECORD_MODULE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CAPABILITY_MODULE = /^cap:[a-z][a-z0-9-]{0,63}$/;
const RECORD_NAME = /^[A-Za-z][a-zA-Z0-9_-]*$/;
const RECORD_ROW_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const LEVELS = new Set(["info", "warning", "error"]);

/**
 * Each browser module this tab loads, by module name: its address and title, whether it is `loading`, `ready`, or
 * `failed` (and why), what it added, its cleanups, the events it listens to, and its `pocket`. One that failed stays,
 * for the Extensions sheet, but adds nothing more (`dead`).
 */
const modules = new Map();
const pages = pageLinks(modules);

/** The modules' names in the order the server lists them: what they add shows in that order. */
let order = [];

const liveRecord = (record) =>
    record !== undefined && !record.gone && !record.dead && modules.get(record.module) === record;

/** A module that runs here: what it adds to points counts once it is set up whole. */
const readyRecord = (module) => {
    const record = modules.get(module);

    return liveRecord(record) && record.status === "ready" ? record : undefined;
};

// Command destinations use the very same records and openers as our own controls. A binding
// can select a declared page piece but cannot supply props or callbacks. The host owns the openers.
const commandHost = {
    ready: readyRecord,
    registration,
    screen: (target) => points.definition(target),
    open: { page: openPage, sheet: openExtensionSheet, panel: openExtPanel },
    opened,
};

/** For the host's labelled controls only. Pins, recovery controls and module actions keep their own semantics. */
export const boundCommand = (id, surface, label, origin) =>
    commandRow(commandHost, id, surface, label, origin);

export function commandPlace(id, place, origin) {
    const command = boundCommand(id, store.state.sheet?.type, place.label, origin);

    return command
        ? { ...place, ...command, destination: true, on: undefined, badge: undefined, dot: false }
        : place;
}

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

/** Points are read while the app draws: say it after. */
const refused = (record, spec, name, error, member) =>
    queueMicrotask(() => {
        console.error(`${record.title}: ${name} refused ${spec.id}`, error);
        report(record, "registration", error, member);
        noticeFrom(
            record,
            "error",
            `${record.title}: ${spec.title} does not fit ${name}: ${reason(error)}`,
        );
    });

const points = createPoints({
    record: readyRecord,
    records: () => order.map(readyRecord).filter(Boolean),
    added: contributions,
    rejected: (record, spec, error) => refused(record, spec, spec.point, error, "contribute"),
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

function markdownSpecOf(kind, matches = () => true, isFallback = () => false) {
    let fallback;

    for (const module of order) {
        const record = modules.get(module);

        if (!liveRecord(record)) {
            continue;
        }

        for (const spec of record.adds[kind].values()) {
            if (!matches(spec)) {
                continue;
            }

            if (!isFallback(record, spec)) {
                return spec;
            }

            fallback ??= spec;
        }
    }

    return fallback;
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
    const spec = markdownSpecOf(
        "fence",
        (each) => each.langs.some((one) => one.toLowerCase() === lang),
        (record, each) => isDefaultFence(record, each.id),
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
        } else if (record.trial) {
            record.trial.refusal ??= { outcome: "setup", detail: { code: "stopped" } };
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

    for (const waiter of [...flushWaiters]) {
        waiter();
    }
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

/**
 * In which run of the server (`hello.server.boot`) this tab first imported from each version's folder, null when that is
 * not sure. A browser never fetches an imported address again, and a restart can give other files the same one. So an
 * entry stays as it is for the page's life, also after a reconnect or once the module went.
 */
const importRuns = new Map();
const MAX_IMPORT_RUNS = 256;
/** The folders whose first import is still under way. */
const importing = new Set();
/** More folders than are kept: from then on, nothing is known of any. */
let importRunsFull = false;
/** The run of the server that the last hello named. */
let currentRun = null;

const runOf = (server) => (typeof server?.boot === "string" && server.boot) || null;
const folderOf = (url) => new URL(".", new URL(url, location.href)).href;

/** The server started again: an import on its way can bring the files of either run. */
function followRun(run) {
    if (run === currentRun) {
        return;
    }

    currentRun = run;

    for (const folder of importing) {
        importRuns.set(folder, null);
    }
}

/** `import(url)`, for a list that came in `run`. Each import of a browser module goes through here. */
function importModule(url, run) {
    const folder = folderOf(url);

    if (importRuns.has(folder)) {
        return import(url);
    }

    if (importRuns.size >= MAX_IMPORT_RUNS) {
        importRunsFull = true;

        return import(url);
    }

    importRuns.set(folder, run === currentRun ? run : null);
    importing.add(folder);

    const loaded = import(url);
    const done = () => importing.delete(folder);

    loaded.then(done, done);

    return loaded;
}

/** Whether all that this tab imported of the version at `url` surely came from the server's run `run`, the present one. */
export function importedIn(url, run) {
    return (
        typeof run === "string" &&
        run !== "" &&
        run === currentRun &&
        run === runOf(store.state.server) &&
        !importRunsFull &&
        importRuns.get(folderOf(url)) === run
    );
}

/** The list the tab loaded last, as a key: the server sends hello again for many reasons. */
let loadedKey = null;
// A delayed service choice cannot follow another person, role, server or session, even away and back.
let serviceVisit = {};

const clientKey = (each) =>
    `${each.module}@${each.url}@${each.groupId ?? ""}@${each.locked === true}@${each.reports === true}@${each.edit?.revision ?? ""}@${Array.isArray(each.tools) ? each.tools.join(",") : ""}`;

/** Load what the server lists now, when it changed. */
function follow(state) {
    const run = runOf(state.server);

    if (
        serviceVisit.me !== state.me ||
        serviceVisit.id !== state.conversationId ||
        currentRun !== run
    ) {
        serviceVisit = { me: state.me, id: state.conversationId };
    }

    // Not in the key: a restart alone loads nothing again.
    followRun(run);

    const listed = state.me ? state.server?.ui : [];
    const list = Array.isArray(listed) ? listed : [];
    // Signed in or not counts too: safe mode says so once someone is.
    const key = [safeMode() ? "safe" : "", state.me ? "in" : "", ...list.map(clientKey)].join("\n");

    if (key === loadedKey && ![...groupLoads.values()].some((group) => !group.sameVisit())) {
        return;
    }

    loadedKey = key;

    // Close the SDK gates before later store listeners can act on a group that just went away.
    for (const { groupId, module, url } of list) {
        const record = modules.get(module);

        if (groupId && record && record.url !== url) {
            record.retiring = true;
        }
    }

    // Not inside the store's own round of listeners: loading changes the store too. Only a list the server sent says
    // which modules went: before it comes, a panel kept from before a reload waits for its module.
    const known = Boolean(state.me) && Array.isArray(listed);

    queueMicrotask(() => {
        if (loadedKey === key) {
            sync(list, known, run);
        }
    });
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

function checkBrowserApi(loaded) {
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
}

// One post-commit window for the whole set, including time spent importing. A slow tab holds no other tab.
export const STARTUP_MS = 15000;
const groupLoads = new Map();

/** Only this person's listed addresses participate. A later ordinary save has no group id. */
function syncGroups(wanted) {
    for (const [id, group] of groupLoads) {
        if (!group.here()) {
            groupLoads.delete(id);
            group.stop();
        }
    }

    const groups = new Map();

    for (const entry of wanted.values()) {
        const { module, groupId } = entry;

        if (!groupId || groupLoads.has(groupId)) {
            continue;
        }

        if (!groups.has(groupId)) {
            groups.set(groupId, []);
        }

        groups.get(groupId).push(entry);
        coming.delete(module);
    }

    for (const [id, entries] of groups) {
        const changed = entries.filter((entry) => modules.get(entry.module)?.url !== entry.url);

        if (changed.length > 0) {
            stageGroup(id, entries.map(clientKey), changed);
        }
    }
}

function stageGroup(id, keys, entries) {
    const visit = serviceVisit;
    let { streamId } = store.state;
    const controller = new AbortController();
    // Not the owner's pre-commit pool: a later Apply can be trying another version already.
    const pool = new Map();
    const failures = new Map();

    const sameVisit = () => {
        // A fresh tab starts at /api/me. Its first event stream is not a reconnect.
        streamId ??= store.state.streamId;

        return visit === serviceVisit && streamId === store.state.streamId;
    };

    const here = () => {
        const listed = store.state.server?.ui?.filter((entry) => entry.groupId === id);

        return (
            !safeMode() &&
            !changingAccount &&
            sameVisit() &&
            listed?.length === keys.length &&
            listed.every((entry, at) => clientKey(entry) === keys[at])
        );
    };

    const stop = () => {
        clearTimeout(timer);
        controller.abort();

        for (const record of pool.values()) {
            discard(record);
        }
    };

    const finish = () => {
        if (controller.signal.aborted || !here()) {
            return;
        }

        groupLoads.delete(id);
        publishGroup(entries, pool, failures, stop);
    };

    const timer = setTimeout(finish, STARTUP_MS);

    groupLoads.set(id, { here, sameVisit, stop });
    entries.sort((a, b) => a.module.localeCompare(b.module));

    // Old drawings can remain while these imports run. Their SDK calls cannot reach the new generation.
    for (const { module } of entries) {
        modules.get(module)?.lifetime.abort();
    }

    const prepare = async (entry) => {
        const tried = trials.get(entry.module);

        // Even a late refusal belongs to this instance. Never run a second setup to hide it.
        if (
            tried?.url === entry.url &&
            tried.trial.prepared &&
            tried.reports === (entry.reports === true)
        ) {
            trials.delete(entry.module);
            pool.set(entry.module, tried);

            return;
        }

        const { outcome } = await checkCandidate(entry, { signal: controller.signal, pool, here });

        if (outcome !== "prepared" && outcome !== "not_applied" && outcome !== "waits") {
            failures.set(entry.module, outcome);
        }
    };

    void Promise.all(entries.map(prepare)).then(finish);
}

/** No callback between installing the first record and the last service, even a cleanup of an old version. */
function publishGroup(entries, pool, failures, stop) {
    const previous = [];
    const next = [];
    const queues = new Map();

    for (const entry of entries) {
        const old = modules.get(entry.module);
        const candidate = pool.get(entry.module);

        if (old) {
            old.gone = true;
            previous.push(old);
        }

        if (candidate?.trial?.refusal) {
            failures.set(entry.module, candidate.trial.refusal.outcome);
        }

        const ready = candidate?.trial?.prepared && !failures.has(entry.module);
        const record = ready ? candidate : recordFor(entry);

        record.starting = true;
        next.push(record);

        if (ready) {
            queues.set(record, install(record, entry));
            record.status = "ready";
        } else {
            // A missing result at the deadline is not evidence of a startup exception.
            record.timedOut = !failures.has(entry.module);
            record.dead = true;
            record.status = "failed";
            record.how = "failed to load";
            record.error = record.timedOut
                ? "Startup timed out"
                : "Could not start with the other extensions";
            modules.set(record.module, record);
        }
    }

    const tell = replaceServices(previous, next);

    redraw();
    stop();

    for (const record of previous) {
        teardown(record);
    }

    for (const [record, trial] of queues) {
        announce(record);
        settle(record, trial.queue);
    }

    tell();

    for (const record of next) {
        record.starting = false;
        record.promoted = liveRecord(record);
    }

    for (const record of next) {
        if (record.promoted) {
            report(record, "loaded");
        } else if (!queues.has(record)) {
            const failure = failures.get(record.module);

            if (failure) {
                report(record, failure === "blocked" ? "registration" : failure);
            }

            notify("error", `${record.title} ${record.how} in this browser: ${record.error}`);
        }
    }
}

/** The version that runs stays until the new one is here: the module can draw the screen that a person looks at. */
function replace(entry, run) {
    const { module, url } = entry;

    if (coming.get(module) === url) {
        return;
    }

    coming.set(module, url);

    const swap = (candidate) => {
        // Another version came since, or the module went.
        if (coming.get(module) !== url) {
            return;
        }

        coming.delete(module);

        const record = modules.get(module);

        if (record) {
            // No setup, subscriptions, or live registrations in this phase. Keep the working record
            // and its fields when the new module cannot supply the methods that it claims.
            if (record.versions || candidate.loaded) {
                let step = "import";

                try {
                    if (record.versions) {
                        if (!candidate.loaded) {
                            throw candidate.error;
                        }

                        step = "api";
                        checkBrowserApi(candidate.loaded);
                        step = "default-export";

                        if (typeof candidate.loaded.default !== "function") {
                            throw new Error("it has no default export function");
                        }
                    }

                    step = "registration";
                    prepareService(candidate.loaded, record.versions);
                } catch (error) {
                    const message = `${entry.title}: ${reason(error)}. The previous browser version is still running.`;

                    record.rejected = { url, error: message };
                    report({ ...entry, reported: new Set() }, step, error);
                    notify("error", message);
                    redraw();

                    return;
                }
            }

            unload(record);
        }

        void load(entry, run, candidate);
    };

    importModule(url, run).then(
        (loaded) => swap({ loaded }),
        (error) => swap({ error }),
    );
}

/** Load what the server lists, and unload what it no longer does or lists at a new address (a new version). */
function sync(list, known, run) {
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

        if (entry?.groupId && entry.url !== record.url) {
            // The whole set changes in publishGroup, never in an individual import's continuation.
            continue;
        }

        const tools = Array.isArray(entry?.tools) ? entry.tools : null;
        // A module reloaded on the server may install other tools, with the same browser module.
        const retooled = tools !== null && String(tools) !== String(record.tools);

        if (entry) {
            record.locked = entry.locked === true;

            if (record.rejected?.url !== entry.url) {
                record.rejected = undefined;
            }
        }

        // One that failed (describing a tool its server module did not have yet, say) gets another go.
        // Do not keep an old browser module alive while fetching the new half of a paired edit.
        if (entry && entry.url !== record.url && triedOf(entry)) {
            // It is set up already, and takes the place of this one below.
            coming.delete(record.module);
            unload(record);
        } else if (
            entry &&
            entry.url !== record.url &&
            record.status === "ready" &&
            !entry.edit &&
            !record.edit
        ) {
            if (!record.rejected) {
                replace(entry, run);
            }
        } else if (
            entry?.url !== record.url ||
            record.reports !== (entry.reports === true) ||
            (retooled && record.dead)
        ) {
            unload(record);
        } else if (retooled) {
            record.tools = tools;
            describersChanged();
        }
    }

    syncGroups(wanted);

    for (const entry of wanted.values()) {
        if (!entry.groupId && !modules.has(entry.module)) {
            const tried = triedOf(entry);

            if (tried) {
                promote(tried, entry);
            } else {
                void load(entry, run);
            }
        }
    }

    // A page or sheet of a module that went closes, and back does not bring back the sheets it had under the one open.
    // One of a module coming back in a new version waits for it.
    const { page, sheet } = store.state;
    const gone = (module) => !wanted.has(module);

    if (page && gone(page.module)) {
        closePage();
    }

    // People belongs to the host. Removing a roster provider must leave the native controls open.
    if (
        (sheet?.type === "ext" || (sheet?.type === "record-share" && sheet.module !== "@pocket")) &&
        gone(sheet.module)
    ) {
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
    if (!record.reports || record.gone || store.state.me?.role !== "owner") {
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
        .then(() => {
            const current = store.state.server?.ui?.find((entry) => entry.module === module);

            if (current?.url === url && current.reports && store.state.me?.role === "owner") {
                return api(`extensions/${encodeURIComponent(`${module}.ts`)}/browser`, body);
            }
        })
        .catch(() => {});
}

/** Run a registration, keeping which member of `pocket` refused it, for a module that fails to load by it. */
function registering(record, member, run) {
    try {
        const result = run();

        if (record.trial) {
            record.trial.after = member;
        }

        return result;
    } catch (error) {
        record.refused = { member, error };

        throw error;
    }
}

// ─── A version that is tried before it is live ───────────────────────────────

/**
 * The versions that this tab tries for the server (`checkCandidate`), by module. Each is a record of its own that is not
 * in `modules`, so nothing that it adds shows, runs, or can be asked for. Its `trial` has:
 *
 * - `queue`: what it asked of the app that waits until it is live, in order. `run()` then does it. When the version goes
 *   instead, `run()` finds a record that is not live, and settles as for any version that went.
 * - `asked`: the last member of `pocket` that gave it a promise which cannot settle before. A setup that never ends
 *   most likely awaits that one.
 * - `modes`: how it chose to show its entries, which it can read back.
 * - `after`: the last member that took what it added. `refusal`: what it asked for that cannot be prepared.
 * - `prepared`: its setup is done. It waits for the server's list.
 *
 * It is no sandbox: what the module does by itself (a listener on the window, storage, a request) happens at once.
 */
const trials = new Map();

/** Throw for a call that cannot be prepared. The version is refused then, also when it catches this. */
function mustBeLive(record, member) {
    if (record.trial) {
        record.trial.refusal ??= { outcome: "blocked", detail: { member } };
    }

    if (record.trial || record.dropped || record.retiring) {
        throw new Error(`pocket.${member}: this version is not live, so it cannot do this`);
    }
}

/** Do it now, or once the version is live. Nothing comes back, and nothing is done for a version that went. */
function whenLive(record, run) {
    if (record.trial) {
        record.trial.queue.push(() => {
            if (liveRecord(record)) {
                run();
            }
        });
    } else if (!record.dropped && !record.retiring) {
        run();
    }
}

/** The same for what gives a promise. `run` must say itself what a version that went gets. */
function later(record, member, run) {
    if (!record.trial) {
        return run();
    }

    const { promise, resolve, reject } = Promise.withResolvers();

    record.trial.asked = member;
    record.trial.queue.push(() => {
        try {
            resolve(run());
        } catch (error) {
            reject(error);
        }
    });

    return promise;
}

function settle(record, queue) {
    for (const run of queue) {
        try {
            run();
        } catch (error) {
            console.error(`${record.title}: a call that waited failed`, error);
        }
    }
}

/**
 * Another module's service, for a version that is only tried: it can keep it, and see which methods there are. A call
 * could change something, so it works only once the version is live, and then goes to the very service.
 */
function gatedService(record, service, provider) {
    const calls = new Map();

    const check = () => {
        mustBeLive(record, "use");

        if (provider?.retiring) {
            throw new Error("pocket.use: this service was replaced");
        }
    };

    const read = (key) => {
        let holder = service;
        let field;

        while (holder !== null && field === undefined) {
            field = Object.getOwnPropertyDescriptor(holder, key);
            holder = Object.getPrototypeOf(holder);
        }

        const plain = field !== undefined && Object.hasOwn(field, "value");
        const value = plain ? field.value : undefined;

        if (typeof value === "function") {
            if (!calls.has(value)) {
                calls.set(value, (...args) => {
                    check();

                    return Reflect.apply(value, service, args);
                });
            }

            return calls.get(value);
        }

        // A getter is the other module's code, and an object can have methods of its own.
        if (field !== undefined && (!plain || Object(value) === value)) {
            check();
        }

        return Reflect.get(service, key, service);
    };

    return new Proxy(Object.create(Object.getPrototypeOf(service)), {
        get: (_, key) => read(key),
        has: (_, key) => Reflect.has(service, key),
        ownKeys: () => Reflect.ownKeys(service),
        getOwnPropertyDescriptor: (_, key) =>
            Object.hasOwn(service, key)
                ? { value: read(key), enumerable: true, configurable: true, writable: true }
                : undefined,
        set: (_, key, value) => {
            check();

            return Reflect.set(service, key, value);
        },
        defineProperty: () => false,
        deleteProperty: () => false,
        setPrototypeOf: () => false,
        preventExtensions: () => false,
    });
}

/** The tried version that the server's list now has, set up and whole. */
function triedOf(entry) {
    const record = trials.get(entry.module);

    if (record?.url !== entry.url || !record.trial.prepared) {
        return undefined;
    }

    // It asked for something since that it cannot have: it starts as any version does.
    if (record.trial.refusal || entry.edit || (entry.reports === true) !== record.reports) {
        discard(record);

        return undefined;
    }

    return record;
}

/** An enabled staged update keeps existing choices. Observe only this promotion, never a later ordinary load. */
export function onPromotion(module, url, run) {
    const record = trials.get(module);

    if (record?.url !== url || !record.trial.prepared) {
        return false;
    }

    record.trial.onLive = run;

    return true;
}

/** The tried version is live: what it added counts from now, and what waited is done, with no second setup. */
function promote(record, entry) {
    const { queue, onLive } = install(record, entry);

    announce(record);
    settle(record, queue);

    // What waited can have stopped it.
    if (liveRecord(record)) {
        record.promoted = true;
        started(record);
    }

    redraw();
    onLive?.();
}

/** Make registrations visible without notifying anyone yet. */
function install(record, entry) {
    const trial = record.trial;

    if (trials.get(record.module) === record) {
        trials.delete(record.module);
    }

    record.trial = null;
    record.tools = Array.isArray(entry.tools) ? entry.tools : null;
    record.locked = entry.locked === true;
    record.shipped = entry.shipped === true;
    modules.set(record.module, record);

    return trial;
}

function announce(record) {
    for (const kind of KINDS) {
        if (record.adds[kind].size > 0) {
            changedKind(kind);
        }
    }

    if (record.calls.size > 0) {
        describersChanged();
    }
}

/** A tried version goes, and was never live: its cleanups run, and nothing of the app is drawn again. */
function discard(record) {
    if (!record.trial) {
        return;
    }

    const { queue } = record.trial;

    if (trials.get(record.module) === record) {
        trials.delete(record.module);
    }

    record.gone = true;
    record.dropped = true;
    record.trial = null;
    settle(record, queue);
    teardown(record, false);
}

/**
 * Try a version of a module that is not live yet: import it, check it, and run its default export 1 time, all apart from
 * the version that runs. `entry` is the row that the server's list gets for it, at the same address. When that list
 * comes, this very setup goes live (`promote`). Until then `signal` ends it, and its cleanups run.
 *
 * The answer is `{ outcome, detail }`, in words that `customizations.ts` knows. It never has what the module threw.
 * `within` is how long the whole of it may take, in ms.
 */
export async function checkCandidate(entry, { replaces, signal, within, pool = trials, here }) {
    // A post-commit group has a separate pool and one deadline covering even unfinished imports.
    const until = within === undefined ? undefined : performance.now() + within;
    const ended = { outcome: "not_applied" };
    const stale = () =>
        signal.aborted || (here && !here()) || (replaces === null && modules.has(entry.module));
    let loaded;

    if (stale()) {
        return ended;
    }

    try {
        loaded = await importModule(entry.url, runOf(store.state.server));
    } catch {
        return signal.aborted ? ended : { outcome: "import" };
    }

    // With nothing to replace, nothing may run here either.
    if (stale()) {
        return ended;
    }

    try {
        checkBrowserApi(loaded);
    } catch {
        return { outcome: "api" };
    }

    if (typeof loaded.default !== "function") {
        return { outcome: "default-export" };
    }

    const record = recordFor(entry);

    // The same comparison as the one before a swap (`replace`), with the version that runs here now.
    try {
        record.versions = prepareService(loaded, readyRecord(entry.module)?.versions);
    } catch (error) {
        return { outcome: "registration", detail: serviceProblem(error) };
    }

    const before = pool.get(entry.module);

    if (before) {
        discard(before);
    }

    const trial = {
        queue: [],
        asked: undefined,
        modes: new Map(),
        after: undefined,
        refusal: null,
        prepared: false,
    };

    record.trial = trial;
    record.pocket = pocketFor(record);
    pool.set(entry.module, record);

    const stopped = Promise.withResolvers();

    const end = () => {
        discard(record);
        stopped.resolve(ended);
    };

    signal.addEventListener("abort", end, { once: true });

    const setup = (async () => loaded.default(record.pocket))().then(
        (dispose) => {
            if (typeof dispose === "function") {
                record.disposers.push(dispose);
            }

            // Refused or ended while it started: what it set up goes.
            if (record.gone) {
                teardown(record, false);
            }

            return { outcome: "prepared" };
        },
        (error) => {
            const refused = record.refused?.error === error && record.refused;
            const kind = ERRORS.find((each) => error instanceof each)?.name;

            return refused
                ? { outcome: "registration", detail: { code: "member", member: refused.member } }
                : { outcome: "setup", detail: { code: "threw", error: kind, after: trial.after } };
        },
    );
    const late = Promise.withResolvers();
    const timer =
        until === undefined
            ? undefined
            : setTimeout(
                  () => late.resolve({ outcome: "waits", detail: { member: trial.asked } }),
                  Math.max(0, until - performance.now()),
              );
    let said = await Promise.race([stopped.promise, setup, late.promise]);

    clearTimeout(timer);

    if (record.gone || signal.aborted) {
        return ended;
    }

    said = trial.refusal ?? said;

    if (said.outcome === "prepared") {
        trial.prepared = true;
    } else {
        signal.removeEventListener("abort", end);
        discard(record);
    }

    return said;
}

/** What this tab keeps of 1 version of a module. */
function recordFor(entry) {
    return {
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
        edit: entry.edit?.revision,
        locked: entry.locked === true,
        lifetime: new AbortController(),
        disposers: [],
        listeners: new Set(),
        // What it offers other modules (`pocket.provide`), from when it is ready.
        service: undefined,
        // A drop-in or an edited built-in. Report only for the owner and only on the paired URL.
        reports: entry.reports === true,
        reported: new Set(),
        // The last registration that `pocket` refused, while it loads.
        refused: null,
        // Replaced or turned off.
        gone: false,
        // Set up, but not live yet (`trials`). `dropped`: it went before it was live.
        trial: null,
        dropped: false,
        // Failed, or stopped: what it set up went, and what it tries later (a timer) does nothing.
        dead: false,
        // How it failed, for its page and sheets: "failed to load", or "was stopped".
        how: null,
        // Its calls in this task, and the pages and sheets it opened and closed lately (`tick`, `chargeOpen`).
        spent: spending(),
    };
}

async function load(entry, run, candidate) {
    const record = recordFor(entry);

    record.pocket = pocketFor(record);
    modules.set(entry.module, record);
    redraw();

    // How far it came, in the words of a report.
    let step = "import";

    try {
        if (candidate && Object.hasOwn(candidate, "error")) {
            throw candidate.error;
        }

        const loaded = candidate ? candidate.loaded : await importModule(entry.url, run);

        if (record.gone || record.retiring) {
            return;
        }

        step = "api";

        checkBrowserApi(loaded);

        step = "default-export";

        if (typeof loaded.default !== "function") {
            throw new Error("it has no default export function");
        }

        step = "registration";
        record.versions = prepareService(loaded);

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

        if (!record.retiring) {
            started(record);
        }
    } catch (error) {
        if (!record.gone && !record.dead && !record.retiring) {
            fail(record, error, "failed to load", step);
        }

        return;
    }

    redraw();
}

/** A module is set up whole: it says so, and what it offers is there. */
function started(record) {
    record.status = "ready";
    report(record, "loaded");

    if (record.service !== undefined) {
        offer(record, record.service);
    }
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

/** Take away what a browser module added, and run its cleanups, last first. One that never was live showed nothing. */
function teardown(record, shown = true) {
    const hadMarkdown = shown && (record.adds.fence.size > 0 || record.adds.mathInline.size > 0);
    const hadSurfaces = shown && record.adds.surfaceComponent.size > 0;
    const hadChips = shown && record.adds.sessionChips.size > 0;
    const hadWords = shown && record.adds.sessionSearch.size > 0;
    const hadCalls = shown && record.calls.size > 0;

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

    record.calls.clear();

    if (hadCalls) {
        describersChanged();
    }

    record.lifetime.abort();
    record.listeners.clear();

    // The open page and sheet still have their original styles and scroll ranges here.
    for (const capture of record.beforeDispose ?? []) {
        capture();
    }

    for (const dispose of record.disposers.splice(0).reverse()) {
        cleanUp(record, dispose);
    }

    withdraw(record);
}

// A retained provider still serves local data. It must not use the replacement's routes or events.
function paired(record) {
    return (
        !record.retiring &&
        (!(record.versions || record.rejected) ||
            store.state.server?.ui?.some(
                (entry) => entry.module === record.module && entry.url === record.url,
            ))
    );
}

// Events from the server: to the listeners of the module that sent them.
onExtensionEvent(({ module, event, data }) => {
    const record = modules.get(module);

    if (record && !paired(record)) {
        return;
    }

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

    if (kind === "layer") {
        spec.place ??= "above";
        checkLayer(spec);
        // Read once, so what is checked is what is kept.
        spec.screens = Object.freeze([...new Set(spec.screens)]);
        spec.contracts = spec.contracts && Object.freeze({ ...spec.contracts });

        return;
    }

    if (kind === "contribution") {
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
        { page: ["escape", "swipe", "address"], sheet: ["wide", "settings"], panel: ["wide"] }[
            kind
        ] ?? [];

    for (const field of flags) {
        if (spec[field] !== undefined && typeof spec[field] !== "boolean") {
            throw new Error(`${name} ${spec.id}: ${field} is true or false`);
        }
    }

    if (kind === "page" || kind === "sheet" || kind === "panel") {
        if (typeof spec.component !== "function") {
            throw new Error(`${name} ${spec.id}: give it a component to show`);
        }

        if (spec.commandPieces !== undefined) {
            if (kind !== "page" || spec.address !== true) {
                throw new Error(
                    `${name} ${spec.id}: commandPieces needs a page with address: true`,
                );
            }

            spec.commandPieces = readCommandPieces(spec.commandPieces);
        }

        if (spec.screen !== undefined) {
            // The app must keep Close and Reset view outside what another module can draw, and settings to their owner.
            if (spec.frame === "own" || spec.settings) {
                throw new Error(
                    `${name} ${spec.id}: screen does not go with a frame of its own, or with settings`,
                );
            }

            spec.screen = readContract(spec.screen, `${name} ${spec.id}`);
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

/** What a beta 5 member that is not there yet throws (`FeatureUnavailable` in `src/server/errors.ts`). */
export function featureUnavailable(feature) {
    return Object.assign(
        new Error(`feature_unavailable: ${feature}: it is not available in this Pi Pocket yet.`),
        { code: "feature_unavailable", feature },
    );
}

/** The host's anchor (`decisions.js`), which `app.js` gives here: no import, so no cycle through the app's modules. */
let hostAnchor = null;

export function setDecisionsAnchor(component) {
    hostAnchor = component;
}

/**
 * Where a whole-window view asks the host to draw its `Decisions` surface (`parts.DecisionsAnchor`, beta 5 design §2.8).
 * The workspace's `parts.DecisionsAnchor` is the same place. Before the app gives it, a hidden mark that draws nothing.
 */
export function DecisionsAnchor() {
    return hostAnchor ? h(hostAnchor) : h("i", { "data-part": "decisions-anchor", hidden: true });
}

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

/** What a module added, changed, or took away of a kind shows. */
function changedKind(kind) {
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

function recordTarget(member, target) {
    const { collection, conversationId } = target ?? {};

    if (
        typeof collection !== "string" ||
        !RECORD_NAME.test(collection) ||
        collection.length > 4096
    ) {
        throw new Error(`pocket.${member}: give a valid collection name`);
    }

    if (
        conversationId !== undefined &&
        (!Number.isSafeInteger(conversationId) || conversationId <= 0)
    ) {
        throw new Error(`pocket.${member}: conversationId must be a positive integer`);
    }

    return { collection, conversationId };
}

function pocketFor(record) {
    const live = () => liveRecord(record) && !record.retiring;
    // A version that is tried keeps what it adds, too. It counts only once that version is live (`promote`).
    const keeps = () => live() || record.trial !== null;

    const changed = (kind) => {
        if (live()) {
            changedKind(kind);
        }
    };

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

        // A choice and a view check name either by `ext:<module>:<id>`.
        const other = { layer: "contribution", contribution: "layer" }[kind];

        if (other && record.adds[other].has(current.id)) {
            throw new Error(
                `pocket.${kind === "layer" ? kind : "contribute"} ${current.id}: a ${other} of this module has the id: give another`,
            );
        }

        if (keeps()) {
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

                changed(kind);
            }
        }

        return Object.freeze({
            update(patch) {
                tick(record);

                if (typeof patch !== "object" || patch === null) {
                    throw new Error(`pocket.${kind} ${current.id}: update takes an object`);
                }

                if (!keeps() || record.adds[kind].get(current.id) !== current) {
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

                changed(kind);
            },
            remove() {
                tick(record);

                if (keeps() && record.adds[kind].get(current.id) === current) {
                    record.adds[kind].delete(current.id);

                    changed(kind);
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

        if (keeps()) {
            record.listeners.add(listener);
        }

        return () => record.listeners.delete(listener);
    };

    /** Its own folder's address, `/x/<module>/<version>/`, where its stylesheets are. */
    const folder = () => new URL(".", new URL(record.url, location.href));

    const pocket = Object.freeze({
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
        isPanelOpen: (id) => keeps() && opened(record, { panel: id }),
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

            if (!keeps()) {
                return () => {};
            }

            let shown = store.state.conversationId;
            let stopped = false;
            let unsubscribe;

            const hear = (id) => {
                try {
                    listener(id);
                } catch (error) {
                    console.error(`${record.title}: an onConversation listener failed`, error);
                }
            };

            const changes = (state) => {
                if (state.conversationId !== shown && live()) {
                    shown = state.conversationId;
                    hear(shown);
                }
            };

            const stop = () => {
                stopped = true;
                unsubscribe?.();
            };

            whenLive(record, () => {
                if (!stopped) {
                    unsubscribe = store.subscribe(changes);
                    changes(store.state);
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
        messages: async (options = {}) => {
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

            return later(record, "messages", async () => {
                const conversationId = store.state.conversationId;

                if (!live() || conversationId === null) {
                    return Object.freeze({ conversationId, messages: [], before: null });
                }

                const query = new URLSearchParams({ limit: String(limit) });

                if (before !== null) {
                    query.set("before", before);
                }

                const page = await api(`c/${conversationId}/messages?${query}`, undefined, {
                    signal,
                });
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

            return later(record, "reveal", () =>
                live() && store.state.conversationId !== null
                    ? jumpToEntry(entryId, { quiet: true })
                    : Promise.resolve(false),
            );
        },
        /**
         * How this browser shows one of this module's inputs (`web.presentEntry` on the server). `kind` is
         * `x.<module>.<name>`. With a mode, it sets it: `open` is the message, `folded` is one line, and `hidden` keeps
         * the turn and shows nothing until Find. The same mode again changes nothing. Without one, it returns this
         * browser's choice, or undefined when there is none yet (the row is folded then).
         */
        entryPresentation(kind, ...mode) {
            tick(record);

            const chosen = modulePresentationMode(kind, { module: record.module });

            if (mode.length === 0) {
                return record.trial?.modes.get(kind) ?? chosen;
            }

            // What does not hold throws now, not once the version is live.
            if (record.trial && PRESENTATION_MODES.includes(mode[0])) {
                record.trial.modes.set(kind, mode[0]);
                whenLive(record, () =>
                    setPresentationMode(kind, mode[0], { module: record.module }),
                );
            } else if (!record.dropped && !record.retiring) {
                setPresentationMode(kind, mode[0], { module: record.module });
            }

            return undefined;
        },
        /** Go home as the app's own Home does, from a session, a page, or a board. */
        openHome() {
            tick(record);

            whenLive(record, () => change() && toSessions());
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

            whenLive(record, () => {
                navigate(
                    value,
                    artifact === ""
                        ? undefined
                        : {
                              sheet: {
                                  type: "viewer",
                                  id: artifact,
                                  ...(Number.isSafeInteger(version) && version > 0
                                      ? { version }
                                      : {}),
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
            });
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

            return later(record, "api", async () => {
                const watching = !body && recordsReady(record.module);

                if (watching) {
                    await watching;
                }

                // A retired editor must not send its old action to the next version's route.
                if (!live() || !paired(record)) {
                    return Promise.reject(new Error("This version of the module is not loaded"));
                }

                // The server refuses it when another version went live as a whole since: its routes can differ.
                const moduleLoad = /^\/x\/[^/]+\/(\d+)-/.exec(record.url)?.[1];

                return api(routeOf(record.module, path), body, { ...options, moduleLoad });
            });
        },
        /**
         * The module's settings (`web.settings` on the server) as the person in this tab may read them: `{ fields,
         * values, set }`, with a secret's value left out (only whether it is `set`).
         */
        settings: () => {
            tick(record);

            return later(record, "settings", () =>
                record.dropped || !paired(record)
                    ? Promise.reject(new Error("This version of the module is not loaded"))
                    : (async () =>
                          api(`extension-settings/${encodeURIComponent(record.module)}`))(),
            );
        },
        /** Hear when the owner changes the module's settings; returns how to stop. */
        onSettings: (run) => listen("onSettings", SETTINGS_EVENT, run),
        /** Read or change this person's own non-secret preferences for the module. */
        preferences(change) {
            tick(record);

            return later(record, "preferences", () => {
                if (!live() || !paired(record)) {
                    return Promise.reject(new Error("This version of the module is not loaded"));
                }

                const path = `extension-preferences/${encodeURIComponent(record.module)}`;

                return change === undefined ? api(path) : api(path, change, { method: "PUT" });
            });
        },
        onPreferences: (run) => listen("onPreferences", "pocket:preferences", run),
        /** No ids or roster data travel on the stream. Re-read through this module's own route. */
        onSharing(listener) {
            tick(record);

            if (typeof listener !== "function") {
                throw new Error("pocket.onSharing: give it a function");
            }

            const { signal } = record.lifetime;
            let stopped = false;
            let unsubscribe;
            let { connection, streamId } = store.state;

            const hear = () => {
                if (!stopped && live() && paired(record)) {
                    try {
                        listener(connection === "open");
                    } catch (error) {
                        console.error(`${record.title}: an onSharing listener failed`, error);
                    }
                }
            };

            const stop = () => {
                stopped = true;
                unsubscribe?.();
                window.removeEventListener("pocket:sharing", hear);
                signal.removeEventListener("abort", stop);
            };

            whenLive(record, () => {
                if (stopped || signal.aborted) {
                    return;
                }

                window.addEventListener("pocket:sharing", hear);
                signal.addEventListener("abort", stop, { once: true });
                ({ connection, streamId } = store.state);
                unsubscribe = store.subscribe((state) => {
                    if (connection !== state.connection || streamId !== state.streamId) {
                        ({ connection, streamId } = state);
                        hear();
                    }
                });
                hear();
            });

            return stop;
        },
        shareRecord(target) {
            tick(record);
            const { collection, conversationId } = recordTarget("shareRecord", target);
            const { row } = target;

            if (row !== undefined && (typeof row !== "string" || !RECORD_ROW_ID.test(row))) {
                throw new Error("pocket.shareRecord: give a valid row id");
            }

            if (
                (row !== undefined && store.state.me?.role !== "owner") ||
                store.state.me?.sessions !== undefined ||
                !paired(record) ||
                !change()
            ) {
                return false;
            }

            // Only a display hint. Keep it out of the sheet key and the request.
            const { label } = target;
            const text =
                typeof label === "string"
                    ? label.slice(0, 1000).replace(/[\s\p{Cc}\p{Cs}\p{Bidi_Control}\u200b]+/gu, " ")
                    : "";

            openSheet({
                type: "record-share",
                id: `${record.module}:${collection}:${row}:${conversationId ?? ""}`,
                module: record.module,
                moduleLoad: /^\/x\/[^/]+\/(\d+)-/.exec(record.url)?.[1],
                title: record.title,
                label: cutText(text, 100),
                collection,
                row,
                conversationId,
            });

            return true;
        },
        useRecordQuery: (path, targets) => useRecordQuery(pocket, path, targets),
        onRecords(target, listener) {
            tick(record);
            const { collection, conversationId } = recordTarget("onRecords", target);
            const { module = record.module } = target;

            if (
                typeof module !== "string" ||
                (!RECORD_MODULE.test(module) && !CAPABILITY_MODULE.test(module))
            ) {
                throw new Error("pocket.onRecords: give a valid module or capability name");
            }

            if (typeof listener !== "function") {
                throw new Error("pocket.onRecords: give a function");
            }

            const { signal } = record.lifetime;
            let stopped = false;
            let unwatch;

            const stop = () => {
                stopped = true;
                signal.removeEventListener("abort", stop);
                unwatch?.();
            };

            whenLive(record, () => {
                if (stopped || signal.aborted) {
                    return;
                }

                const spec = { consumer: record.module, module, collection, conversationId };

                unwatch = watchRecords(spec, () => {
                    if (!live() || !paired(record)) {
                        return;
                    }

                    try {
                        listener();
                    } catch (error) {
                        console.error(`${record.title}: an onRecords listener failed`, error);
                    }
                });
                signal.addEventListener("abort", stop, { once: true });
            });

            return stop;
        },
        // Beta 5 (`beta5-contracts.md`): reads of the tables that the manifest's `browser.reads` declares.
        data: createPocketData(record.module, {
            later: (member, run) => {
                tick(record);

                return later(record, member, run);
            },
            whenLive: (run) => whenLive(record, run),
            signal: record.lifetime.signal,
        }),
        // A live record query, only while the depth flag `recordsV2` is on (`record-watch.js`).
        ...(DEPTH.recordsV2 && {
            watchQuery(target, onChange) {
                tick(record);
                const { collection, conversationId } = recordTarget("watchQuery", target);
                const { module = record.module, query } = target;

                if (
                    typeof module !== "string" ||
                    (!RECORD_MODULE.test(module) && !CAPABILITY_MODULE.test(module))
                ) {
                    throw new Error("pocket.watchQuery: give a valid module or capability name");
                }

                if (query === null || typeof query !== "object" || Array.isArray(query)) {
                    throw new Error("pocket.watchQuery: give a query object");
                }

                if (typeof onChange !== "function") {
                    throw new Error("pocket.watchQuery: give a function");
                }

                const { signal } = record.lifetime;
                let stopped = false;
                let watch;

                const stop = () => {
                    stopped = true;
                    signal.removeEventListener("abort", stop);
                    watch?.stop();
                };

                whenLive(record, () => {
                    if (stopped || signal.aborted) {
                        return;
                    }

                    const spec = {
                        consumer: record.module,
                        module,
                        collection,
                        conversationId,
                        query,
                    };

                    watch = watchRecordQuery(spec, (current, error) => {
                        if (!live() || !paired(record)) {
                            return;
                        }

                        try {
                            onChange(current, error);
                        } catch (failure) {
                            console.error(`${record.title}: a watchQuery listener failed`, failure);
                        }
                    });
                    signal.addEventListener("abort", stop, { once: true });
                });

                // A version on trial starts its query once it is live: until then, no id and no result.
                return Object.freeze({
                    get watchId() {
                        return watch?.watchId;
                    },
                    get current() {
                        return watch?.current;
                    },
                    stop,
                });
            },
        }),
        /** Hear an event the module sends (`web.send` on the server); returns how to stop. */
        on(event, run) {
            tick(record);

            if (typeof event !== "string" || typeof run !== "function") {
                throw new Error("pocket.on: give it an event name and a function");
            }

            const listener = { event, run };

            if (keeps()) {
                record.listeners.add(listener);
            }

            return () => record.listeners.delete(listener);
        },
        /** A short notice, as the app's own: `info`, `warning`, or `error`. A few at a time (`NOTICES`). */
        notify(level, message) {
            tick(record);

            const text = String(message);

            whenLive(record, () => {
                if (live()) {
                    noticeFrom(record, LEVELS.has(level) ? level : "info", text);
                }
            });
        },
        // ─── Points and services, which any module can offer another (`points.js`) ───
        definePoint(id, spec) {
            const handle = add("point", { ...spec, id }, "definePoint");
            const name = pointName(record.module, id);

            return Object.freeze({ id: name, Component: pointComponent(record, name), ...handle });
        },
        contribute: (point, spec) => add("contribution", { ...spec, point }, "contribute"),
        /** An addition beside the body of each screen that it names. It takes no view's place, and knows no other. */
        layer(spec) {
            // Each screen costs what a contribution of its own would, before the list is read.
            if (Array.isArray(spec?.screens)) {
                spec.screens.forEach(() => tick(record));
            }

            return add("layer", spec);
        },
        /** What the module of a screen publishes for add-ons, as it declared that: never its functions or live data. */
        screen(target) {
            tick(record);

            const address = screenAddress(target);
            const info = address && points.definition(target)?.info;

            if (!info?.contract) {
                return null;
            }

            const { use: _, ...contract } = readyRecord(address[1]).adds[address[2]].get(
                address[3],
            ).screen;

            return Object.freeze(contract);
        },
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

                if (keeps()) {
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

            if (record.dropped || record.retiring) {
                return undefined;
            }

            if (!record.trial) {
                return serviceOf(module, record.lifetime.signal);
            }

            // Its own is still that of the version that runs, which goes before this one is live.
            const service =
                module === record.module ? undefined : serviceOf(module, record.lifetime.signal);

            return service && gatedService(record, service, modules.get(module));
        },
        resolveService(module, version, methods) {
            tick(record);

            if (typeof module !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(module)) {
                throw new Error("pocket.resolveService: name a browser module");
            }

            const visit = serviceVisit;
            // A version that is tried may see what there is. It may not call it.
            let looking = true;

            const found = resolveVersion(
                () => {
                    const { me, server, conversationId } = store.state;

                    if (!looking) {
                        mustBeLive(record, "resolveService");
                    }

                    if (
                        !keeps() ||
                        changingAccount ||
                        safeMode() ||
                        !me ||
                        Array.isArray(me.sessions) ||
                        visit !== serviceVisit ||
                        me !== visit.me ||
                        conversationId !== visit.id ||
                        (!record.trial &&
                            !server?.ui?.some((entry) => entry.module === record.module)) ||
                        !server?.ui?.some((entry) => entry.module === module)
                    ) {
                        return undefined;
                    }

                    const provider = readyRecord(module);

                    return provider?.retiring ? undefined : provider;
                },
                version,
                methods,
            );

            looking = false;

            return found;
        },
        onService(module, run) {
            tick(record);

            if (typeof module !== "string" || typeof run !== "function") {
                throw new Error("pocket.onService: name a module, and give a function");
            }

            if (!keeps()) {
                return () => {};
            }

            // Its own service: only what comes once this version is the one that runs.
            const now = () => (module === record.module ? undefined : serviceOf(module));
            const seen = now();
            let stopped = false;
            let stop;

            whenLive(record, () => {
                if (stopped) {
                    return;
                }

                stop = onService(record, module, () => live() && run());

                // It came, changed, or went while this version waited.
                if (now() !== seen) {
                    run();
                }
            });

            return () => {
                stopped = true;
                stop?.();
            };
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

            whenLive(record, () => {
                if (live() && store.state.conversationId !== null) {
                    insertIntoComposer(text, [], {
                        inline: options?.inline === true,
                        fileMention: options?.mention === true,
                    });
                }
            });
        },
        pip: Object.freeze({
            /** Give PiP text as the person's message: in its box to review, or sent after a tap (`askPipFrom`). */
            ask(text, options) {
                tick(record);

                if (typeof text !== "string" || text.trim() === "" || text.length > INSERT_MAX) {
                    throw new Error(`pocket.pip.ask: give it text, up to ${INSERT_MAX} characters`);
                }

                return later(record, "pip", () =>
                    live()
                        ? askPipFrom(
                              `the extension “${record.title}”`,
                              text,
                              options?.send === true,
                          )
                        : Promise.resolve({
                              ok: false,
                              reason: "This version of the module is not loaded",
                          }),
                );
            },
        }),
        /**
         * Hide or reorder a slot's items, the app's own too, for the people who load this module: what a person chooses
         * in Appearance → Layout wins. Again for the same slot replaces it; `remove` takes it back.
         */
        arrange(slot, arrangement) {
            tick(record);

            const current = arrangementOf(slot, arrangement);

            if (keeps()) {
                record.arrangements.set(slot, current);
            }

            if (live()) {
                redraw();
            }

            return Object.freeze({
                remove() {
                    tick(record);

                    if (keeps() && record.arrangements.get(slot) === current) {
                        record.arrangements.delete(slot);

                        if (live()) {
                            redraw();
                        }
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

            const shown = () => {
                if (live()) {
                    describersChanged();
                    redraw();
                }
            };

            if (keeps()) {
                record.calls.set(current.tool, current);
                shown();
            }

            return Object.freeze({
                remove() {
                    tick(record);

                    if (keeps() && record.calls.get(current.tool) === current) {
                        record.calls.delete(current.tool);
                        shown();
                    }
                },
            });
        },
        // Its own page and sheet only, and only while this version is loaded: a timer that outlived it opens or closes
        // nothing, not even the page of the version after it.
        pageHref(id, piece) {
            tick(record);

            if (!keeps() || !isId(id) || record.adds.page.get(id)?.address !== true) {
                throw new Error("pocket.pageHref: give the id of your page with address: true");
            }

            return pages.href(record.module, id, piece);
        },
        openPage(id, options) {
            tick(record);

            if (!isId(id)) {
                throw new Error("pocket.openPage: give it the id of one of its pages");
            }

            whenLive(record, () => change() && openPage(record.module, id, options));
        },
        closePage() {
            tick(record);

            whenLive(record, () => {
                if (live() && store.state.page?.module === record.module && change()) {
                    closePage();
                }
            });
        },
        openPanel(id) {
            tick(record);

            if (!isId(id)) {
                throw new Error("pocket.openPanel: give it the id of one of its panels");
            }

            whenLive(record, () => change() && openExtPanel(record.module, id));
        },
        closePanel() {
            tick(record);

            whenLive(record, () => {
                if (live() && selectedPanel()?.module === record.module && change()) {
                    closeExtPanel();
                }
            });
        },
        openSheet(id, props) {
            tick(record);

            if (!isId(id)) {
                throw new Error("pocket.openSheet: give it the id of one of its sheets");
            }

            if (props !== undefined && (typeof props !== "object" || props === null)) {
                throw new Error("pocket.openSheet: its props are an object");
            }

            whenLive(record, () => change() && openExtensionSheet(record.module, id, props));
        },
        closeSheet() {
            tick(record);

            whenLive(record, () => {
                const sheet = store.state.sheet;

                if (live() && sheet?.type === "ext" && sheet.module === record.module && change()) {
                    closeSheet();
                }
            });
        },
        /**
         * Load a stylesheet from the browser module's folder (`look.css`); it goes with this version. One that does
         * not load says so in a notice. The promise says whether it applies: false when it does not load, or this
         * version goes first. It never rejects, for the many who do not wait for it.
         */
        style(path) {
            tick(record);

            if (!keeps()) {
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

            return later(record, "style", () => {
                if (!live()) {
                    return Promise.resolve(false);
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
            });
        },
        /** Run `dispose` when this version goes: an edit, or the module turned off. Gone or failed already: now. */
        onDispose(dispose) {
            tick(record);

            if (typeof dispose !== "function") {
                throw new Error("pocket.onDispose: give it a function");
            }

            if (!keeps()) {
                cleanUp(record, dispose);

                return;
            }

            record.disposers.push(dispose);
        },
    });

    return pocket;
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
export function openPage(module, id, options) {
    if (!isId(id)) {
        return;
    }

    if (modules.get(module)?.adds.page.get(id)?.address === true) {
        pages.open(module, id, options?.piece, options?.replace === true);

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

/** Links, Back and Forward between views of one addressed page stay in one opening, and so keep its draft. */
const pageOpening = (page) => page?.opening ?? page;

const openings = new WeakMap();
const noOpening = draftOpening(() => false);

/**
 * The same screen id can open again, including for a different person or session. One opening stays the same object
 * wherever the window draws it. A closed one stays closed, also while its panel slides away.
 */
function openingOf(kind, instance) {
    if (!instance) {
        return noOpening;
    }

    const shows = () => {
        const { state } = store;

        return kind === "panel"
            ? state.extPanel === instance && canShowPanel(state)
            : (kind === "page" ? pageOpening(state.page) : state[kind]) === instance;
    };

    const held = openings.get(instance);

    if (held && (held.current() || !shows())) {
        return held;
    }

    const { me, conversationId } = store.state;
    const next = draftOpening(
        () =>
            shows() &&
            store.state.me?.id === me?.id &&
            store.state.me?.role === me?.role &&
            store.state.conversationId === conversationId,
    );

    openings.set(instance, next);

    return next;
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
    if (record?.retiring) {
        return;
    }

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

    if (record?.rejected && record.rejected.url === url) {
        return { status: "failed", error: record.rejected.error };
    }

    if (record === undefined || (url !== undefined && record.url !== url)) {
        return safeMode() && order.includes(module) ? { status: "off", error: null } : undefined;
    }

    if (record.starting) {
        return { status: "loading", error: null };
    }

    return {
        status: record.status,
        error: record.error,
        ...(record.timedOut && { timedOut: true }),
    };
}

/**
 * How this tab's copy stands at exactly `url`, for a check that the server asks for (`live-apply.js`): `ready`,
 * `not_ready`, or `wrong_url`. It only looks: nothing loads, draws, or is reported.
 */
export function browserModuleCheck(module, url, requirePromotion = false) {
    const record = modules.get(module);

    if (record !== undefined && record.url !== url) {
        return "wrong_url";
    }

    return liveRecord(record) &&
        record.status === "ready" &&
        record.reports &&
        !coming.has(module) &&
        (!requirePromotion || record.promoted)
        ? "ready"
        : "not_ready";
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
            ["layer", "Existing screens"],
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
    ].filter((point) => Object.hasOwn(LAYOUT_VIEWS, point));

    if (slots.length > 0) {
        const slot = slots.length === 1 ? slots[0] : undefined;

        points.push({
            kind: "view",
            action: "Choose in Layout",
            where: `Appearance → Layout${slot ? ` → ${LAYOUT_VIEWS[slot]}` : ""}`,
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
        .map((entry) => railItem(entry, group));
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
function railItem({ record, spec, id }, surface) {
    const entry = { record, spec, id };
    const command =
        surface &&
        record !== PLAIN &&
        boundCommand(id, surface, spec.title, { record, spec, kind: "rail" });
    const label = command?.label ?? spec.title;
    const own = spec.pressed !== undefined;
    const open = own
        ? dockValue(spec.pressed, false)
        : opened(record, spec) || dockValue(spec.current, false);
    const toggles = !command && (own || spec.page !== undefined || spec.panel !== undefined);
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
            title=${command?.label ?? title}
            aria-label=${[label, hint || badge, lit && "working", news && "something new"].filter(Boolean).join(", ")}
            aria-pressed=${toggles ? open : undefined}
            onPointerDown=${onPointerDown && ((event) => onPointerDown(event))}
            onClick=${command?.run ?? onClick}
        >
            <${Icon} path=${iconPath} size=${19} stroke=${1.65} />
            <span class=${`tool-label ${hint ? "menu-row-label" : ""}`}>
                <span class="menu-name">${label}</span>${hint && html`<small>${hint}</small>`}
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
            command:
                record !== PLAIN &&
                boundCommand(id, group === "activity" ? "activity" : "menu", spec.label, {
                    record,
                    spec,
                    kind: "menu",
                }),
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
export function extensionLauncherItems(destinations = false) {
    const list = added("launcher");
    const given = new Set(list.map(({ record, spec }) => itemId(record, spec)));

    const items = list
        .filter(({ spec }) => dockAvailable(spec))
        .map(({ record, spec }) => ({
            ...typedCommand(launcherAction(record, spec, itemId(record, spec), activate)),
            ...(destinations && {
                command: boundCommand(
                    launcherCommand(itemId(record, spec)) ?? itemId(record, spec),
                    "launcher",
                    spec.label,
                    { record, spec, kind: "launcher" },
                ),
            }),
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

/** What waits for the next redraw of what extensions add (`flush`): a search that waits for a module to load again. */
const flushWaiters = new Set();

/** The next redraw, or the end of `signal`, whichever comes first. */
function nextFlush(signal) {
    return new Promise((resolve) => {
        // An abort before this wait began fires no event: it ends the wait at once.
        if (signal.aborted) {
            resolve();

            return;
        }

        const done = () => {
            flushWaiters.delete(done);
            signal.removeEventListener("abort", done);
            resolve();
        };

        flushWaiters.add(done);
        signal.addEventListener("abort", done, { once: true });
    });
}

/**
 * The source `id` of `module` as it is now: a reload of the module makes a new version of it. While the new version
 * loads, it waits for it. Undefined when the module or the source is gone.
 */
async function liveMention(module, id, signal) {
    for (;;) {
        const record = modules.get(module);

        if (signal.aborted || !liveRecord(record)) {
            return undefined;
        }

        const spec = record.adds.mention.get(id);

        if (spec !== undefined) {
            return { record, spec };
        }

        if (record.status !== "loading") {
            return undefined;
        }

        await nextFlush(signal);
    }
}

/** How often 1 search follows its module to a new version before it gives up. */
const MENTION_TRIES = 3;

const REPLACED = Symbol("replaced");

/** 1 source's answer to 1 search: its items, or `REPLACED` when its module loaded again meanwhile. */
async function askMention({ record, spec }, query, signal) {
    // Stopped while `liveMention` answered: the abort event has fired already, and no wait below would hear it.
    if (signal.aborted) {
        return [];
    }

    const replaced = () => !liveRecord(record) || record.adds.mention.get(spec.id) !== spec;
    let stop;
    const aborted = new Promise((resolve) => {
        stop = () => resolve([]);
        signal.addEventListener("abort", stop, { once: true });
    });
    let settled = false;
    // A new version (a reload) ends the wait for the old one at once.
    const swapped = new Promise((resolve) => {
        const look = () =>
            nextFlush(signal).then(() =>
                signal.aborted || settled ? undefined : replaced() ? resolve(REPLACED) : look(),
            );

        look();
    });

    try {
        const found = await Promise.race([
            (async () => spec.search(String(query), Object.freeze({ signal })))(),
            aborted,
            swapped,
        ]);

        if (signal.aborted) {
            return [];
        }

        return found === REPLACED || replaced() ? REPLACED : mentionItems(found);
    } catch (error) {
        if (!signal.aborted && !told.has(spec)) {
            told.add(spec);
            console.error(`${record.title}: mention ${spec.id} failed`, error);
        }

        return replaced() ? REPLACED : [];
    } finally {
        settled = true;
        signal.removeEventListener("abort", stop);
    }
}

/**
 * The sources that extensions add to the @ list: `{ id, title, module, iconPath, search }`. `search(query, signal)` never
 * rejects, and answers `[]` at once when `signal` aborts, even when the module goes on. A search that a reload of its
 * module overtakes asks the new version again (F bug 6): its words never come back empty only because of the reload.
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
                for (let tries = 0; tries < MENTION_TRIES; tries++) {
                    const live = await liveMention(record.module, spec.id, signal);

                    if (live === undefined) {
                        return [];
                    }

                    const found = await askMention(live, query, signal);

                    if (found !== REPLACED) {
                        return found;
                    }
                }

                return [];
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
        render: () => {
            const place = {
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
            };

            const shown =
                record === PLAIN ? place : commandPlace(id, place, { record, spec, kind: "place" });

            return html`<${PlaceTile} place=${shown} />`;
        },
    };
}

function placeTile(record, spec, action) {
    const id = itemId(record, spec);
    const place = {
        id,
        label: spec.title,
        iconPath: pathOf(spec),
        badge: badgeFor(spec),
        on: opened(record, action),
        run: () => activate(record, action),
    };
    const shown =
        action !== spec && !spec.place
            ? commandPlace(id, place, { record, spec, kind: "panel" })
            : place;

    return html`<${PlaceTile} place=${shown} />`;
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
    composer: composerItems,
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

const toolSlotTitle = (key) => `Tool cards: ${key === "*" ? "all others" : key}`;

/** Only tool cards have a choice per key here. File viewers keep their own picker and their old storage keys. */
function toolViewSlots(module) {
    const slots = {};
    const point = points.definition(TOOL_POINT);

    if (point?.spec.mode === "keyed") {
        for (const { record, spec } of drawingsOf(TOOL_POINT)) {
            if (record.module === module) {
                for (const key of keysOf(spec)) {
                    slots[`${TOOL_POINT}/${key}`] = toolSlotTitle(key);
                }
            }
        }
    }

    return slots;
}

/** Each layer in each place, made once for each version: what fails or changes in one screen leaves the others alone. */
const layerSpecs = new WeakMap();

function layerOn(record, layer, target) {
    if (!layerSpecs.has(layer)) {
        layerSpecs.set(layer, new Map());
    }

    const made = layerSpecs.get(layer);

    if (!made.has(target)) {
        made.set(
            target,
            Object.freeze({ ...layer, point: target, contract: layer.contracts?.[target] }),
        );
    }

    return { ...viewOf(record, made.get(target), target), layer: true };
}

/** A screen as it is for this person now. None when its module is off or locked, it is a protected one, or it takes no layers. */
const layered = (target) => {
    const screen = points.definition(target);

    return screen?.info?.layers.length > 0 ? screen : undefined;
};

/** Whether the screen has the layer's place. A module's own rows are only for a layer that names the contract. */
const placed = (info, { place, contracts }, target) =>
    (contracts?.[target] === undefined ? info : (info.contract ?? info)).layers.includes(place);

/** The screens for which a layer has another version than the one there: said once for each version of either. */
const unfit = new WeakMap();

function fitting(record, spec, target) {
    const { info } = layered(target);
    const problem = versionProblem(info, spec.contracts?.[target]);

    if (problem === null) {
        return true;
    }

    if (!unfit.has(info)) {
        unfit.set(info, new WeakSet());
    }

    if (!unfit.get(info).has(spec)) {
        unfit.get(info).add(spec);
        refused(record, spec, target, new Error(problem), "layer");
    }

    return false;
}

/** The layers of the modules that run, `{ record, spec, target }`, on the screens that are there. */
const layersThere = () =>
    added("layer")
        .filter(({ record }) => readyRecord(record.module) === record)
        .flatMap(({ record, spec }) =>
            spec.screens
                .filter(
                    (target) =>
                        layered(target) &&
                        fitting(record, spec, target) &&
                        placed(points.definition(target).info, spec, target),
                )
                .map((target) => ({ record, spec, target })),
        );

function layerSlots(module) {
    const slots = {};

    for (const { record, spec, target } of layersThere()) {
        if (module === undefined || record.module === module) {
            slots[layerSlot(target, contributionId(record.module, spec.id))] =
                `${screenTitle(target)}: ${spec.title}`;
        }
    }

    return slots;
}

/** A screen's name in Layout, with its module's when it is not the app's own. */
function screenTitle(target) {
    const { record: owner, spec } = points.definition(target) ?? {};
    const title = spec?.title ?? CORE_SCREENS[target]?.title ?? target.slice("screen:".length);

    return owner ? `${owner.title}: ${title}` : title;
}

/** Only registered data from a ready module. A new revision needs a new review, even with the same title. */
export function layoutPresets(size) {
    return points.entries("core:layout").flatMap(({ record, spec }) => {
        const values = acceptedData(spec)?.preset[size];

        return values
            ? [
                  {
                      key: revisionOf(spec),
                      title: spec.title,
                      module: record.module,
                      values,
                  },
              ]
            : [];
    });
}

/** Module drawings and opt-in core slots. Only core can make an action independently selectable. */
export function childViewSlots(module) {
    const slots = toolViewSlots(module);

    for (const spec of readyRecord(module)?.adds.contribution.values() ?? []) {
        const definition = points.definition(spec.point);

        if (
            definition?.spec.mode === "slot" &&
            (definition.record ? !definition.spec.runs : definition.spec.selectable === true)
        ) {
            slots[slotOf(spec)] = titleOf(spec, definition.spec);
        }
    }

    return { ...slots, ...layerSlots(module) };
}

/** The same live targets in Appearance → Layout, including failed contributions so a choice can be reset. */
export function screenChoices() {
    const slots = {};

    for (const { record, spec } of added("contribution")) {
        if (
            record.status === "ready" &&
            (screenAddress(spec.point) || spec.point === "pocket-files.picker") &&
            stands(record, spec)
        ) {
            const { record: owner, spec: slot } = points.definition(spec.point);

            // What ships is no other choice: with nothing else there, there is nothing to choose.
            if (
                record.shipped &&
                DEFAULTS[slotOf(spec)] === contributionId(record.module, spec.id)
            ) {
                continue;
            }

            slots[slotOf(spec)] = owner
                ? `${owner.title}: ${titleOf(spec, slot)}`
                : titleOf(spec, slot);
        }
    }

    // Sensitive cards need an explicit local choice, even before any card was selected.
    for (const client of store.state.server?.ui ?? []) {
        if (client.transcript && readyRecord(client.module)?.url === client.url) {
            Object.assign(slots, toolViewSlots(client.module));
        }
    }

    // An unavailable rule or drawing still has its own Reset. An old choice can be waiting for its registration.
    for (const screen of separateProviders) {
        for (const slot of [screen.target, ...screenSlots(screen)]) {
            if (viewChoice(slot)) {
                slots[slot] ??= choiceTitle(slot, screen.title);
            }
        }
    }

    // Even after the author turns the module off, keep a way to forget this choice.
    if (store.state.me?.role === "owner" && viewChoice(commandSlot)) {
        slots[commandSlot] = COMMAND_TITLE;
    }

    Object.assign(slots, layerSlots());

    // A layer that is off, or whose screen is away, keeps its choice. It can still be let go here.
    for (const slot of Object.keys(viewChoices())) {
        const layer = layerOf(slot);

        if (layer) {
            slots[slot] ??= `${screenTitle(layer.target)}: ${layer.id.split(":")[1]}`;
        }
    }

    return slots;
}

/** A module's own tool shows its card with no choice at all: to reset that one would change nothing. */
function ownToolCard(key, id) {
    const { chosen } = toolCards(drawingsOf(TOOL_POINT), key, null, null, null, new Set());

    return chosen !== undefined && contributionId(chosen.record.module, chosen.spec.id) === id;
}

/**
 * The views in use that Layout has no part of its own for: of modules' points, of the app's smaller places, and of
 * single tools. Only a choice that stands now, also one that failed. A place that goes with another one, such as the
 * session index with the session list, is that one's to reset, and a file viewer has its choice over the file.
 */
export function chosenViews() {
    const slots = {};

    for (const [slot, chosen] of Object.entries(viewChoices()).sort()) {
        if (
            Object.hasOwn(LAYOUT_VIEWS, slot) ||
            !viewOptions(slot).some(({ id }) => id === chosen)
        ) {
            continue;
        }

        if (slot.startsWith(`${TOOL_POINT}/`)) {
            const key = slot.slice(TOOL_POINT.length + 1);

            if (!ownToolCard(key, chosen)) {
                slots[slot] = toolSlotTitle(key);
            }

            continue;
        }

        const { record: owner, spec, info } = points.definition(slot) ?? {};

        if (spec?.mode === "slot" && !info && (owner ? !spec.runs : spec.selectable === true)) {
            slots[slot] = spec.title;
        }
    }

    return slots;
}

const openViewChoices = (slot) => openSheet({ type: "appearance", tab: "layout", area: slot });
const commandSlot = behaviorSlot(COMMAND_SCREEN);
const choiceTitle = (slot, title) =>
    slot === commandSlot
        ? COMMAND_TITLE
        : slot.startsWith("behavior:")
          ? `${title}: rule`
          : slot.startsWith("drawing:")
            ? `${title}: view`
            : title;
const titleOf = (spec, slot) =>
    spec.behavior ? `${slot.title}: what they do` : choiceTitle(slotOf(spec), slot.title);
const viewOf = (record, spec, point = spec.component ? spec.point : slotOf(spec)) => ({
    id: contributionId(record.module, spec.id),
    key: `view:${revisionOf(spec)}`,
    pocket: record.pocket,
    point,
    component: spec.component,
    spec,
    // For the app's own frame around a drawing that keeps a draft. No module gets them.
    record,
    draftVersion: draftSchema(record, spec),
});

/** Whether a new version of a module is on its way here, not one that failed or went. */
function onItsWay(module) {
    const record = modules.get(module);

    // While one version goes and the next has not begun, there is neither.
    return record ? record.status === "loading" : !safeMode() && order.includes(module);
}

/** Whether a contribution can draw in its point: one of the app's, or a module's that takes it. Only an owner's decides. */
const stands = (record, spec) =>
    ((spec.behavior === undefined && slotOf(spec) !== commandSlot) ||
        store.state.me?.role === "owner") &&
    points.takes(spec.point, record, spec);

/** A contribution by the id that choices and defaults have. */
function registration(id) {
    const colon = id.indexOf(":", 4);
    const record = readyRecord(id.slice(4, colon));

    return { record, spec: record?.adds.contribution.get(id.slice(colon + 1)) };
}

setChoiceLookup((id) => registration(id).spec);

function findView(id) {
    const { record, spec } = registration(id);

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
    list(slot) {
        const layer = layerOf(slot);

        return layer
            ? this.layers(layer.target).filter(({ id }) => id === layer.id)
            : added("contribution")
                  .filter(
                      ({ record, spec }) =>
                          record.status === "ready" &&
                          slotOf(spec) === slot &&
                          stands(record, spec),
                  )
                  .map(({ record, spec }) => viewOf(record, spec));
    },
    /** Who can add to a screen, and each place of one layer. */
    layers: (target) =>
        layersThere()
            .filter((each) => each.target === target)
            .map(({ record, spec }) => layerOn(record, spec, target)),
    layer(id) {
        return layersThere()
            .filter(({ record, spec }) => contributionId(record.module, spec.id) === id)
            .map(({ record, spec, target }) => layerOn(record, spec, target));
    },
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
    // Nothing to draw for `id` now, as it or the module with its point changes.
    waits: (id, point) => onItsWay(id.split(":")[1]) || onItsWay(point.split(".")[0]),
    failed({ id, spec, pocket, point, layer }, error) {
        // One failure restores all instances of this view, not the module's other drawings.
        redraw();
        queueMicrotask(() => {
            const record = modules.get(pocket.module);
            // A point's own default is part of its definition.
            const current =
                record?.adds.contribution.get(spec.id) === spec ||
                record?.adds.point.get(spec.id) === spec ||
                (layer && layerSpecs.get(record?.adds.layer.get(spec.id))?.get(point) === spec);

            if (current && layer) {
                report(record, "view", error, point);
                noticeFrom(
                    record,
                    "error",
                    `${spec.title} failed: ${reason(error)}. ${screenTitle(point)} goes on without it. Tap to choose.`,
                    () => openViewChoices(layerSlot(point, id)),
                );
            } else if (current) {
                const definition = points.definition(spec.point);
                const own =
                    LAYOUT_VIEWS[point] ?? (definition?.info && titleOf(spec, definition.spec));

                report(record, "view", error, spec.behavior ? spec.point : point);
                noticeFrom(
                    record,
                    "error",
                    own
                        ? `${spec.title} failed: ${reason(error)}. Using the built-in ${own}. Tap to choose a view.`
                        : `${spec.title} failed: ${reason(error)}`,
                    own ? () => openViewChoices(slotOf(spec)) : undefined,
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
                // For the shipped picker, keep the tree's private context behind real host
                // parts. A retained action ends with its listing, provider, or local grant.
                () =>
                    name === "pocket-files.picker"
                        ? {
                              model: props.model,
                              actions: props.actions,
                              parts: props.parts,
                              instance: props.model,
                          }
                        : { props },
                undefined,
                // The module that draws this decides how long it stands.
                { own: false },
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

                if (!liveRecord(asker) || asker.retiring) {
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

/** A definition draws its current selection, or each drawing in order. Use the same live entries,
 * guards and subscription as a module that needs to lay them out itself. No second registration. */
function pointComponent(record, name) {
    return function Point(props) {
        const value = usePoint(record, name);
        const fallback = props.fallback ?? null;

        if (!value || !liveRecord(record) || record.retiring) {
            return fallback;
        }

        if (typeof value === "function") {
            return h(value, props);
        }

        if (Array.isArray(value)) {
            const drawings = value.filter((each) => each.Component);

            return drawings.length
                ? drawings.map(({ id, Component }) => h(Component, { ...props, key: id }))
                : fallback;
        }

        const { forKey, ...rest } = props;
        const Selected = forKey === undefined ? null : value.get(forKey);

        return Selected ? h(Selected, rest) : fallback;
    };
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

    if (!isPointName(name) || Object.hasOwn(VIEW_SLOTS, name)) {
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

/**
 * Runs a module's `use` above the body of its screen, which others can draw (`screen` in its spec): so its state stays
 * when a view comes, fails or goes. It is a neighbor of the body, not around it: a new version of the module starts again
 * here, and what others draw there stays.
 */
function Published({ live, contract, props, broken }) {
    live.given = live.open = null;

    const given = contract.use(props);

    live.given = given;

    try {
        live.open = readScreen(contract, given);
    } catch (error) {
        // The module's own drawing goes on. Nothing goes out to others.
        broken(error);
    }

    useLayoutEffect(() => {
        // Its own state changed: the body has not drawn that yet.
        if (live.drawn !== given) {
            live.redraw?.();
        }
    });

    return null;
}

const FIELDS = 'textarea, input:not([type]), input[type="text"], input[type="search"]';

/** The body beside `Published`. A field with an `id` keeps the keyboard and the caret when another view draws it. */
class PublishedBody extends Component {
    componentWillUnmount() {
        this.props.live.redraw = undefined;
    }

    getSnapshotBeforeUpdate() {
        const field = document.activeElement;

        return this.props.body.current?.contains(field) && field.id && field.matches(FIELDS)
            ? { field, range: [field.selectionStart, field.selectionEnd, field.selectionDirection] }
            : null;
    }

    componentDidUpdate(_, __, kept) {
        if (!kept || kept.field.isConnected) {
            return;
        }

        const again = () => {
            const field = this.props.body.current?.querySelector(`#${CSS.escape(kept.field.id)}`);

            if (document.activeElement === document.body && field?.matches(FIELDS)) {
                field.focus({ preventScroll: true });
                field.setSelectionRange(...kept.range);
            }
        };

        again();
        // A view that failed as it drew gives its place back in the next pass.
        requestAnimationFrame(again);
    }

    render({ live, draw }) {
        live.redraw = () => this.setState({});
        live.drawn = live.given;

        return draw();
    }
}

/** A part draws under its own module's name: a failure there is not the view's that placed it. */
const PartOf = ({ draw }) => draw();

/** What a module offers of its screen now, for `screenBody`: each action and part as the app hands it on. */
function openScreen(record, kind, title, contract, live) {
    if (!live.open) {
        return null;
    }

    const { actions, parts, name: says, ...data } = live.open;
    const { rows } = contract;
    // What goes beside a row stands with 1 part of it: the first in the contract. The others are its details.
    const whole = rows && contract.parts.find((part) => part.endsWith(`:<${rows}>`))?.split(":")[0];

    const failed = (name) => (error) => {
        console.error(`${record.title}: ${title}: ${name} failed`, error);
        noticeFrom(record, "error", `${record.title}: ${title}: ${reason(error)}`);
    };

    // Asked again at the press: the module may have taken the action or the row away since it drew. Nothing comes back, and
    // an error is the module's: whoever pressed does not get its words.
    const act =
        (name) =>
        (...args) => {
            const now = live.open;
            let given = null;

            if (!now?.actions[name]) {
                return;
            }

            try {
                given = readArgs(contract, name, args, now.model);
            } catch (error) {
                console.error(`${record.title}: ${title}: ${reason(error)}`);
            }

            if (given) {
                try {
                    Promise.resolve(now.actions[name](...given)).catch(failed(name));
                } catch (error) {
                    failed(name)(error);
                }
            }
        };

    const part = (name, draw) => {
        const [each, id] = name.split(/:(.*)/s);

        const node = html`<${Guard}
            name=${`${title}: ${name}`}
            reset=${live.given}
            onError=${(error) => liveRecord(record) && report(record, kind, error)}
        >
            <${PartOf} draw=${draw} />
        <//>`;

        return id !== undefined && each === whole ? listRow(id, node) : node;
    };

    // Asked for all rows at once, so that 2 with the same name can be told apart. It is the module's own code: when it
    // fails, that is not the failure of an add-on that shows a name.
    let names;

    const name = (id) => {
        try {
            names ??= rowNames(data.model[rows].map((row) => [row.id, String(says(row.id) ?? "")]));
        } catch (error) {
            names = () => "";

            // Names are asked for at each draw: say it once.
            if (!live.unnamed) {
                live.unnamed = true;
                console.error(`${record.title}: ${title}: name failed`, error);
                report(record, kind, error);
            }
        }

        return names(id);
    };

    return {
        ...data,
        actions: Object.fromEntries(Object.keys(actions).map((each) => [each, act(each)])),
        parts: Object.fromEntries(
            Object.entries(parts).map(([each, draw]) => [each, () => part(each, draw)]),
        ),
        ...(says && { name }),
    };
}

/** What a page or sheet shows: its component once its module is ready, else why not. */
function Body({ kind, record, spec, title, props, close, recover, instance, mark, body }) {
    // What the module publishes of this screen now, when it does.
    const live = useRef({}).current;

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

    const { module } = record;
    const { id } = spec;
    const point = points.definition(screenTarget(module, kind, id));
    const published = spec.screen;

    // A Guard that caught a failure stays with it until its component changes (the page added again, or updated).
    const original = () => {
        const node = html`<${Drawn}
            component=${spec.component}
            props=${{ ...props, pocket: record.pocket, close, ...(published && { screen: { ...live.given, Row: ScreenRow } }) }}
        />`;

        // Its `use` failed, and that Guard says so. There is nothing to draw it with.
        if (published && !live.given) {
            return null;
        }

        return html`<${Guard}
            key=${`${record.url}#${componentId(spec.component)}`}
            name=${title}
            recover=${recover}
            onError=${(error) => liveRecord(record) && report(record, kind, error)}
        >
            ${mark ? mark(node) : node}
        <//>`;
    };

    const draw = () => {
        if (point?.record !== record || !point.info) {
            return original();
        }

        return screenBody(point.info, original, {
            module,
            kind,
            id,
            title,
            close,
            instance,
            version: `${record.url}#${componentId(spec.component)}`,
            current: () =>
                liveRecord(record) &&
                record.adds[kind].get(id) === spec &&
                (kind === "sheet"
                    ? store.state.sheet === instance
                    : kind === "page"
                      ? pageOpening(store.state.page) === instance
                      : !props.leaving),
            describe: () => {
                const model = {};

                if (kind === "panel") {
                    model.beside = props.beside;
                    model.leaving = props.leaving;
                } else if (
                    kind === "sheet" &&
                    Array.isArray(props.sessions) &&
                    props.sessions.every((each) => Number.isSafeInteger(each) && each > 0)
                ) {
                    model.sessions = Object.freeze([...props.sessions]);
                }

                return { model };
            },
            published: () => openScreen(record, kind, title, published, live),
        });
    };

    if (!published) {
        return draw();
    }

    const broken = (error) =>
        queueMicrotask(() => {
            if (!told.has(spec)) {
                told.add(spec);
                console.error(`${record.title}: ${title} publishes nothing now`, error);
                report(record, kind, error);
                noticeFrom(
                    record,
                    "error",
                    `${record.title}: ${title}: ${reason(error)}. Add-ons do not show there.`,
                );
            }
        });

    return [
        html`<${Guard}
            key=${`use:${record.url}#${componentId(published.use)}`}
            name=${title}
            onError=${(error) => liveRecord(record) && report(record, kind, error)}
        >
            <${Published}
                live=${live}
                contract=${published}
                props=${{ ...props, pocket: record.pocket, close }}
                broken=${broken}
            />
        <//>`,
        html`<${PublishedBody} key="body" live=${live} body=${body} draw=${draw} />`,
    ];
}

/** Reset view, in the app's own frame around a module's screen: while the person has a view or a layer of others there. */
function resetOf(kind, target, title) {
    const screen = target && points.definition(screenTarget(target.module, kind, target.id));

    return screen?.info && html`<${ResetView} screen=${{ target: screen.info.target, title }} />`;
}

const draftSchema = (record, spec) =>
    !record?.locked && !spec?.settings && isId(spec?.draftVersion) && spec.draftVersion;

/** Keep the lifetime of the host frame independent of the version and its guarded drawing. */
function DraftBody({ kind, instance, body, record, spec, title, props, onClose, frame, recover }) {
    const schema = draftSchema(record, spec);
    const opening = openingOf(kind, instance);
    const close = useCallback(() => {
        if (liveRecord(record) && opening.current()) {
            onClose();
        }
    }, [record, opening, onClose]);
    // A non-participating panel can follow session changes without remounting. A participating
    // one belongs to this opening even while its replacement is still loading.
    const scoped = useRef(false);

    if (record?.status === "ready") {
        scoped.current = Boolean(schema);
    }

    return html`<${ScreenDraft}
        key=${scoped.current ? componentId(opening) : undefined}
        body=${body}
        kind=${kind}
        opening=${opening}
        record=${record}
        schema=${schema}
        draw=${(useDraft) => {
            const node = html`<${Body}
                key=${schema}
                kind=${kind}
                instance=${instance}
                record=${record}
                spec=${spec}
                title=${title}
                props=${useDraft ? { ...props, useDraft } : (props ?? {})}
                close=${close}
                recover=${recover}
                body=${body}
                mark=${useDraft && body.mark}
            />`;

            return frame ? html`<${PanelFrame} ...${frame} body=${body}>${node}<//>` : node;
        }}
    />`;
}

/** An extension's page in the conversation's place: its title, a close button, and what it draws. */
export function ExtensionPage() {
    const target = store.state.page;
    const record = modules.get(target?.module);
    const spec = readyRecord(target?.module)?.adds.page.get(target?.id);
    const title = spec?.title ?? record?.title ?? "Extension";
    // A page that keeps Esc for itself (`escape: false`): read as the key comes, as it may change.
    const keepsEscape = useRef(false);
    const body = useRef(null);
    // A `close` kept from another view of an addressed page does not close the one that shows now.
    const close = useCallback(() => {
        if (store.state.page === target) {
            closePage();
        }
    }, [target]);

    keepsEscape.current = spec?.escape === false;
    useBack(!target?.href, closePage);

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

    // Never mount a different or unregistered page while a new version loads or access changes.
    if (target?.href && !pages.available(record, target)) {
        return null;
    }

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
            ${resetOf("page", target, title)}
            <button
                class="icon-button"
                title="Back to the conversation (Esc)"
                aria-label="Close"
                onClick=${closePage}
            >
                <${Icon} name="close" />
            </button>
        </header>
        <div class="ext-page-body" ref=${body}>
            <${DraftBody}
                kind="page"
                instance=${pageOpening(target)}
                onClose=${close}
                body=${body}
                record=${record}
                spec=${spec}
                title=${title}
                props=${target?.href ? { piece: target.piece } : {}}
            />
        </div>
    </section>`;
}

/** An extension's sheet (`{ type: "ext", module, sheetId, props }`). */
export function ExtensionSheet({ sheet }) {
    const record = modules.get(sheet.module);
    const spec = readyRecord(sheet.module)?.adds.sheet.get(sheet.sheetId);
    const title = spec?.title ?? record?.title ?? "Extension";
    const body = useRef(null);

    return html`<${Sheet}
        title=${title}
        onClose=${closeSheet}
        wide=${spec?.wide === true}
        size=${spec?.size}
        bodyRef=${body}
        actions=${resetOf("sheet", { module: sheet.module, id: sheet.sheetId }, title)}
    >
        <${DraftBody}
            kind="sheet"
            instance=${sheet}
            onClose=${closeSheet}
            body=${body}
            record=${record}
            spec=${spec}
            title=${title}
            props=${sheet.props}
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
    const scroller = useRef(null);
    const dock = useMemo(ownedDock, []);
    const beside = panelsBeside();

    if (!dockAvailable(spec) || (leaving && !spec)) {
        return null;
    }

    const frame = { record, spec, target, title, beside, leaving };

    const own = spec?.frame === "own";
    const recover = () => html`<${PanelFrame} ...${frame}>
        <div class="error-box">${title} failed to open.</div>
    <//>`;

    // Legacy docks (including the separately selected Browser and Files) keep their own lifetime.
    if (own && !draftSchema(record, spec)) {
        return html`<${Body}
            kind="panel"
            instance=${record}
            record=${record}
            spec=${spec}
            title=${title}
            props=${{ beside, leaving }}
            close=${close}
            recover=${recover}
        />`;
    }

    // Keep the same draft host across a loading frame, even if the next module draws its own dock.
    return html`<${DraftBody}
        kind="panel"
        instance=${target}
        onClose=${closeExtPanel}
        body=${own ? dock : scroller}
        record=${record}
        spec=${record?.status === "ready" ? spec : undefined}
        title=${title}
        props=${{ beside, leaving }}
        frame=${own ? undefined : frame}
        recover=${own ? recover : undefined}
    />`;
}

/** Even a broken custom frame needs a close button and Back. The host draws these outside its guard. */
function PanelFrame({ record, spec, target, title, beside, leaving, body, children }) {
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
            ${resetOf("panel", target, title)}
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
        <div class="ext-panel-body" ref=${body}>${children}</div>
    </section>`;
}
