// Slots: places in the app built from named items, the app's own and extensions' alike, in one order that a person and
// extensions can change. The app's items have `core:` names (`core:files`, `core:cache`), extensions' `ext:<module>:<id>`.
// What shows, and where, comes in layers: each item's default place, then where an extension asked to put its own item
// (`before`, `after`), then what extensions arranged (`pocket.arrange`), then this browser's person's own choices
// (Appearance → Layout), which win. An `optional` item is hidden until the person shows or orders it. Fixed items (the
// menu, Lancet Guard) always show, in their own place; `required` ones (the rail's Sessions) always show too, but move.
// The rail's `pin` items show while they are pinned (`railPins` in theme.js), however that was done.
import { Fragment, h } from "preact";
import {
    isRailPinned,
    prefs,
    railPins,
    railPinsChanged,
    resetRailPins,
    setPrefs,
    toggleRailPin,
} from "./theme.js";

/** The slots, with their names for people and where extensions' items go by default. */
export const SLOTS = {
    rail: { label: "Navigation", extensions: 500 },
    topbar: { label: "Top bar buttons", extensions: 550 },
    status: { label: "Status line items", extensions: 500 },
    places: { label: "Places", extensions: 1000 },
    composer: { label: "Message box buttons", extensions: 500 },
    reply: { label: "Under Pi's answers", extensions: 500 },
};

/**
 * The app's own items, by slot: `{ id, label, order, fixed, required, optional, pin, pins, available(), render(context),
 * detail(context) }`, and in the rail `place(where)` for a module's button that is no pin. `available` says whether its feature is there at all: without it the item is not drawn, and Layout
 * does not list it. `render` gives what shows, or null when it has nothing to show now; `detail`, what a tap on the
 * status line says of it. `context` is what the place that draws the slot gives: the answer, for the actions under one.
 */
const core = new Map(Object.keys(SLOTS).map((slot) => [slot, []]));
/** Where extensions' items come from (`extension-ui.js`): `(slot) => items`, with `before` and `after` too. */
let extensionItems = () => [];
/** What extensions arranged: `(slot) => [{ module, title, hide, order }]`, in the server's order of modules. */
let extensionArrangements = () => [];
/** Counts changes to the items and arrangements above: each slot's order (`arranged`) is kept until the next. */
let version = 0;
/** Each slot's order as it was last worked out: `{ version, layout, pins, list, key }`. */
const kept = new Map();

/** Add one of the app's own items to a slot. */
export function defineItem(slot, item) {
    core.get(slot).push(item);
    version++;
}

/** Where extensions' items and arrangements come from: `extension-ui.js`, which imports this module. */
export function fromExtensions(items, arrangements) {
    extensionItems = items;
    extensionArrangements = arrangements;
    version++;
}

/** Extensions' items or arrangements changed: `extension-ui.js` says so as they do, before it draws them. */
export function slotsChanged() {
    version++;
}

/**
 * The items named in `ids` take the places those items had, in the order `ids` gives; the rest stay where they are. So
 * an order saved before an item came still holds, and the new item keeps its default place.
 */
function reorder(list, ids) {
    // Each id once: a list with an id twice would put one item in two places, and drop another.
    const named = [...new Set(ids)]
        .map((id) => list.find((item) => item.id === id))
        .filter(Boolean);
    const places = new Set(named);
    let next = 0;

    return list.map((item) => (places.has(item) ? named[next++] : item));
}

/** Move `item` just before or after the item named `target`, when that one is there. */
function place(list, item, target, after) {
    const rest = list.filter((each) => each !== item);
    const at = rest.findIndex((each) => each.id === target);

    if (at === -1) {
        return list;
    }

    rest.splice(after ? at + 1 : at, 0, item);

    return rest;
}

/**
 * Every item of a slot, in the order it shows: `{ item, hidden, hiddenBy }`, `hiddenBy` naming the extension that hid it
 * when the person made no choice of their own. Items that show nothing now (no artifacts yet, say) are here too: the
 * Layout settings list them all. Worked out again only when the items, what extensions arranged, or the person's
 * layout changed: the top bar, the message box, the status line, and each of Pi's answers ask on every draw.
 */
export function arranged(slot) {
    return keptFor(slot).list;
}

function keptFor(slot) {
    const { layout, railPins: pins } = prefs();
    const last = kept.get(slot);

    if (last?.version === version && last.layout === layout && last.pins === pins) {
        return last;
    }

    const list = arrange(slot);
    const next = {
        version,
        layout,
        pins,
        list,
        key: list
            .map(({ item, hidden }) => `${item.id}${item.revision ?? ""}${hidden ? "-" : "+"}`)
            .join(),
    };

    kept.set(slot, next);

    return next;
}

function arrange(slot) {
    const pins = railPins();
    const defaultPlace = (item) =>
        item.pin
            ? SLOTS[slot].extensions +
              (pins.includes(item.id) ? pins.indexOf(item.id) : pins.length) / 1000
            : (item.order ?? SLOTS[slot].extensions);
    let list = [...core.get(slot), ...extensionItems(slot)]
        .map((item, index) => ({ item, index }))
        .sort(
            (a, b) =>
                defaultPlace(a.item) - defaultPlace(b.item) ||
                // Pins that are not pinned share one place: their own order says which comes first.
                (a.item.order ?? SLOTS[slot].extensions) -
                    (b.item.order ?? SLOTS[slot].extensions) ||
                a.index - b.index,
        )
        .map(({ item }) => item);

    for (const item of list.filter((each) => each.before || each.after)) {
        list = place(list, item, item.before ?? item.after, item.before === undefined);
    }

    // Fixed items keep their places: the rest move around them.
    const fixed = list.map((item, index) => [item, index]).filter(([item]) => item.fixed);
    const arrangements = extensionArrangements(slot);
    const mine = prefs().layout?.[slot] ?? {};

    list = list.filter((item) => !item.fixed);

    for (const arrangement of arrangements) {
        list = reorder(list, arrangement.order ?? []);
    }

    list = reorder(list, mine.order ?? []);

    for (const [item, index] of fixed) {
        list.splice(index, 0, item);
    }

    return list.map((item) => {
        if (item.fixed || item.required || item.pin) {
            return { item, hidden: Boolean(item.pin) && !pins.includes(item.id), hiddenBy: null };
        }

        const by = arrangements.find((each) => each.hide?.includes(item.id));
        const choice = mine.hidden?.[item.id];
        // An order saved while it showed (before it was optional) keeps it: `move` says which ones were hidden.
        const optional = item.optional === true && !mine.order?.includes(item.id);

        return {
            item,
            hidden: choice ?? (optional || by !== undefined),
            hiddenBy: choice === undefined && by ? by.title : null,
        };
    });
}

/** The items of a slot that Layout lists: `arranged`, less those of a feature that is off (`available`). */
export const layoutItems = (slot) =>
    arranged(slot).filter(({ item }) => item.available?.() ?? true);

/**
 * What a slot shows now: `{ id, node, detail, pin }` for each item that shows and has something to show, in its order. Each
 * node keeps its item's key, so a reorder moves it rather than drawing it again. `pin` is also true for the rail's item
 * that gives several pins at once (`pins`).
 */
export function slotItems(slot, context = {}) {
    return layoutItems(slot)
        .filter(({ hidden }) => !hidden)
        .map(({ item }) => ({
            id: item.id,
            node: item.render(context),
            detail: item.detail?.(context),
            pin: item.pin === true || item.pins === true,
        }))
        .filter(({ node }) => node !== null && node !== undefined && node !== false)
        .map(({ node, ...entry }) => ({ ...entry, node: h(Fragment, { key: entry.id }, node) }));
}

/**
 * The items of a slot that can fold into a menu when their place is narrow (`fold`: 1 first, 2 only when it is tighter),
 * each as `{ id, fold, ...what item.more(context) gives }`, in the slot's order. Hidden items and items that have nothing
 * to give now are not here. The message box folds its buttons into its ⋯ button this way (`composer-more.js`).
 */
export function slotMore(slot, context = {}) {
    return layoutItems(slot)
        .filter(({ hidden, item }) => !hidden && item.fold !== undefined)
        .map(({ item }) => ({ id: item.id, fold: item.fold, ...item.more?.(context) }))
        .filter((entry) => entry.name !== undefined);
}

/**
 * What a slot holds and how it is arranged, as one string: for a place that draws again only when its inputs change
 * (the transcript's answers), so a change to the slot draws it again.
 */
export const slotKey = (slot) => keptFor(slot).key;

// ─── This browser's person's own choices ─────────────────────────────────────

function saveMine(slot, change) {
    const layout = prefs().layout ?? {};
    const mine = change(layout[slot] ?? {});

    setPrefs({ layout: { ...layout, [slot]: mine } });
}

/** Show or hide an item, over what any extension asked. */
export function setShown(slot, id, shown) {
    if (arranged(slot).some(({ item }) => item.id === id && item.pin)) {
        if (isRailPinned(id) !== shown) {
            toggleRailPin(id);
        }

        return;
    }

    saveMine(slot, (mine) => ({ ...mine, hidden: { ...mine.hidden, [id]: !shown } }));
}

/** Move an item one place up (`-1`) or down (`1`) among the items that can move and that show. */
export function move(slot, id, by) {
    const movable = (list) => list.filter(({ item }) => !item.fixed).map(({ item }) => item.id);
    const ids = movable(arranged(slot));
    const seen = movable(layoutItems(slot).filter(({ hidden }) => !hidden));
    const from = seen.indexOf(id);
    const other = from === -1 ? undefined : seen[from + by];

    if (other === undefined) {
        return;
    }

    const at = ids.indexOf(id);
    const to = ids.indexOf(other);

    [ids[at], ids[to]] = [ids[to], ids[at]];
    // The order names every item: an optional one that is hidden now must stay so.
    const off = arranged(slot).filter(({ item, hidden }) => item.optional === true && hidden);

    saveMine(slot, (mine) => ({
        ...mine,
        order: ids,
        hidden: { ...Object.fromEntries(off.map(({ item }) => [item.id, true])), ...mine.hidden },
    }));
}

/** Whether this person changed a slot: Reset has something to do. */
export const slotChanged = (slot) =>
    Object.keys(prefs().layout?.[slot] ?? {}).length > 0 || (slot === "rail" && railPinsChanged());

/** Back to the defaults and what extensions arranged. */
export function resetSlot(slot) {
    saveMine(slot, () => ({}));

    if (slot === "rail") {
        resetRailPins();
    }
}
