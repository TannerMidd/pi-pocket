// What Pi Pocket ships in its own places: a decision of the product, which no module makes for itself. A row counts only
// for a module that comes with Pi Pocket (`shipped` in the server's list), so a drop-in cannot take one by its name. Add
// a row in the commit that ships its module. No imports, so Node tests it.

/** What draws, or runs, in one of the app's places when the person chose nothing: `ext:<module>:<contribution>`. */
export const DEFAULTS = Object.freeze({
    navigation: "ext:pocket-navigation:rail",
    "core:navigation-menu": "ext:pocket-navigation:menus",
    "core:open-file": "ext:pocket-files:open",
    "core:suggest-mentions": "ext:pocket-files:mentions",
    home: "ext:pocket-home:page",
    workspace: "ext:pocket-workspace:windows",
    topbar: "ext:pocket-topbar:bar",
    sessions: "ext:pocket-sessions:list",
    "core:session-index": "ext:pocket-sessions:index",
    conversation: "ext:pocket-transcript:page",
    message: "ext:pocket-transcript:message",
    turn: "ext:pocket-transcript:answer",
    activity: "ext:pocket-transcript:activity",
    composer: "ext:pocket-composer:box",
    "core:artifacts": "ext:pocket-artifact-views:lists",
    "core:artifact-viewer": "ext:pocket-artifact-views:viewer",
    "core:artifact-card": "ext:pocket-artifact-views:card",
    "core:widgets": "ext:pocket-widget-views:library",
    "core:widget-card": "ext:pocket-widget-views:card",
    "core:widget-panel": "ext:pocket-widget-views:panel",
    "core:background": "ext:pocket-automations:background",
    "core:background-status": "ext:pocket-automations:background-status",
    "core:schedules": "ext:pocket-automations:schedules",
    "core:schedules-status": "ext:pocket-automations:schedules-status",
    "core:webhooks": "ext:pocket-automations:webhooks",
    "core:watch-bar": "ext:pocket-automations:watch-bar",
    pip: "ext:pip:panel",
    "core:pip-box": "ext:pip:box",
    "core:pip-mark": "ext:pip:mark",
    assistant: "ext:pip:voice",
    "core:assistant-setup": "ext:pip:setup",
    "core:assistant-home": "ext:pip:home",
    "core:plan-bar": "ext:pocket-progress:plan",
    "core:plan-draft": "ext:pocket-progress:draft",
    "core:goal-bar": "ext:pocket-progress:goal",
    "core:context-summary": "ext:pocket-progress:summary",
    "core:memory": "ext:memory:lessons",
    work: "ext:pocket-running:work",
    links: "ext:pocket-running:links",
    running: "ext:pocket-running:board",
    subagents: "ext:pocket-running:subagents",
    peeks: "ext:pocket-peeks:tiles",
    // The owner's alone: everyone else gets the same rows from the app (`session-menu.js`).
    "behavior:core:sheet:session": "ext:pocket-session-menu:rows",
});

/** Shipped fence registrations that act as migrated defaults and yield to ordinary registrations. */
const DEFAULT_FENCES = new Set(["pocket-diff-fences:diff"]);

/** Whether a fence registration is a migrated shipped default (`shipped` is the server's word, never the module's). */
export const isDefaultFence = ({ module, shipped }, id) =>
    shipped === true && DEFAULT_FENCES.has(`${module}:${id}`);

/** The points that draw a part of the app that views had before it was a point: `parts.Welcome` of `home`. */
export const PARTS = Object.freeze({
    Welcome: "pocket-home.welcome",
    Pane: "pocket-workspace.pane",
});

/** The points that draw the parts of the session list that views had before they were points. */
export const SESSION_PARTS = Object.freeze({
    Header: "pocket-sessions.header",
    Search: "pocket-sessions.search",
    Tabs: "pocket-sessions.tabs",
    List: "pocket-sessions.rows",
});

/** The point that takes what an older member of `pocket` adds, from every module. */
export const ADAPTERS = Object.freeze({ fileViewer: "pocket-files.viewer" });

/** The keyed view of a tool call. Each key has its own choice; `*` supplies the fallback. */
export const TOOL_POINT = "pocket-transcript.tool";

/** What a saved choice of a keyed point is called, before its key, where one was saved before the point was. */
export const CHOICES = Object.freeze({ "pocket-files.viewer": "file:" });

/** Items whose name people saved (orders, pins, keys) before a module had them: `<module>:<id>`, and that name. */
const ITEMS = Object.freeze({
    "browser:browser": "core:browser",
    "goals:until": "core:until",
    "memory:memory": "core:memory",
    "plan:plan": "core:plan",
    "pip:pip": "core:pip",
    "pip:assistant": "core:assistant",
    "pip:assistant-setup": "core:assistant-setup",
    "pocket-artifact-views:artifacts": "core:artifacts",
    "pocket-artifact-views:all-artifacts": "core:all-artifacts",
    "pocket-widget-views:widgets": "core:next-widget",
    "pocket-widget-views:library": "core:widgets",
    "pocket-widget-views:open": "core:open-widgets",
    "pocket-automations:background": "core:background",
    "pocket-automations:schedules": "core:schedules",
    "pocket-automations:schedule": "core:schedule",
    "pocket-automations:watch": "core:watch",
    "pocket-automations:watch-command": "core:watch-command",
    "pocket-automations:webhooks": "core:webhooks",
    "pocket-automations:here-background": "core:background",
    "pocket-automations:here-schedules": "core:schedules",
    "pocket-files:changes": "core:changes",
    "pocket-files:files": "core:files",
    "pocket-peeks:peeks": "core:peeks",
    "pocket-running:running": "core:running",
    "pocket-running:subagents": "core:subagents",
});

/** An item's name in its slot, in saved orders, pins, and keys. `shipped` is the server's word, never the module's. */
export function itemName({ module, shipped }, id) {
    const row = `${module}:${id}`;

    return shipped === true && Object.hasOwn(ITEMS, row) ? ITEMS[row] : `ext:${row}`;
}

/** Items whose key only starts a command in the message box: after other words it would be no command. */
const STARTS_COMMAND = new Set(["core:until"]);

/** Whether an item's key can run with `draft` in the message box. When not, it leaves the draft as it is. */
export const keyFits = (item, draft) => !STARTS_COMMAND.has(item) || draft === "";

/**
 * Where those items stand in a slot before the person moves them. The rail's is also the order of their rows in Activity
 * and Tools, and of the pins that Layout offers.
 */
const ORDERS = Object.freeze({
    composer: Object.freeze({ "core:plan": 400 }),
    topbar: Object.freeze({
        "core:subagents": 100,
        "core:changes": 200,
        "core:peeks": 300,
        "core:files": 400,
        "core:browser": 500,
        "core:artifacts": 600,
    }),
    places: Object.freeze({
        "core:files": 10,
        "core:changes": 20,
        "core:browser": 30,
        "core:artifacts": 100,
        "core:widgets": 200,
        "core:pip": 700,
        "core:peeks": 800,
    }),
    menu: Object.freeze({ "core:subagents": 100, "core:assistant": 100 }),
    rail: Object.freeze({
        "core:assistant": 300,
        "core:running": 410,
        "core:subagents": 420,
        "core:widgets": 430,
        "core:all-artifacts": 440,
        "core:pip": 450,
        "core:peeks": 460,
        "core:open-widgets": 600,
    }),
});

/** An item's order in `slot`, by its `itemName`: undefined for one that Pi Pocket gives no place there. */
export function itemOrder(item, slot) {
    const orders = Object.hasOwn(ORDERS, slot) ? ORDERS[slot] : {};

    return Object.hasOwn(orders, item) ? orders[item] : undefined;
}
