// Which view a person chose for each part of the app (`views.js`), in this browser: `{ [slot]: "ext:<module>:<id>" }`.
// No entry is the app's own view. A choice stays while its extension is off or fails, so it is back when that is.
// No imports from views or extension-ui: both use this store.
import {
    behaviorSlot,
    drawingSlot,
    layerOf,
    screenSlot,
    screenSlots,
    separateProviders,
} from "./screens.js";
import { store } from "./store-state.js";
import { activeLayout, editLayout } from "./layout-profiles.js";
import { portableView } from "./layout-format.js";
import { knownFromPage } from "./view-cache.js";
import {
    keepTabLooks,
    keepTabViews,
    settleViews,
    TAB_LOOK,
    tabLooks,
    withTabViews,
} from "./tab-look.js";

/** Everyone's choices who signed in here, by person: `{ [personId]: { [slot]: id } }`. */
const KEY = "pocket.views";
const ID = /^ext:[^:\s]+:\S+$/;
const isView = (value) => typeof value === "string" && ID.test(value);

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

function saved() {
    try {
        const value = JSON.parse(localStorage.getItem(KEY) ?? "null");

        return isRecord(value) ? value : {};
    } catch {
        return {};
    }
}

let everyone = saved();
let memoryOnly = false;

/** A click can come before another tab's storage event. Do not drop a choice that only this page could keep. */
export function refreshViewChoices() {
    if (!memoryOnly) {
        everyone = saved();
    }
}

/** Only what names a view: storage can hold anything. */
const views = (choices) =>
    Object.fromEntries(Object.entries(choices).filter(([, view]) => isView(view)));

/** Who is signed in: as the server says, or before it did, as the page it sent does. */
const person = () => (store.state.me === undefined ? knownFromPage()?.user.id : store.state.me?.id);

/** What this person chose for every tab of this browser. */
const shared = () => {
    const id = person();
    const mine = id !== undefined && Object.hasOwn(everyone, id) ? everyone[id] : null;

    return isRecord(mine) ? mine : {};
};

/** The same, with the look over it that this tab alone has. */
const own = () => withTabViews(shared());

const changed = () => store.set((state) => ({ extensionsRev: state.extensionsRev + 1 }));

// The few screens that separate a rule's provider from the drawing. Do not ask a module or run its validator to
// interpret a stored choice. Wait until its registration is here, and then keep that assignment in memory.
let registration;

export function setChoiceLookup(lookup) {
    registration = lookup;
}

/** The screens whose rule must not hear its own results, by each key of theirs. A layer's key names its screen. */
const pairs = new Map();

for (const screen of separateProviders) {
    const [drawing, rule] = screenSlots(screen);

    const pair = { drawing, rule };

    for (const slot of [screen.target, drawing, rule]) {
        pairs.set(slot, pair);
    }
}

const pairOf = (slot) => pairs.get(slot) ?? pairs.get(layerOf(slot)?.target);

/**
 * The keys that may not have the same module as `slot`: of a rule, all that draws on its screen, and of what draws, the
 * rule. None on the other screens.
 */
export function rivals(slot, choices) {
    const pair = pairOf(slot);

    if (!pair) {
        return [];
    }

    return slot === pair.rule
        ? [
              pair.drawing,
              ...Object.keys(choices).filter((each) => pairOf(each) === pair && layerOf(each)),
          ]
        : [pair.rule];
}

const provider = (id) => id.split(":")[1];
const conflicting = (slot, id, choices) =>
    isView(id)
        ? rivals(slot, choices).filter(
              (other) => isView(choices[other]) && provider(choices[other]) === provider(id),
          )
        : [];

export const conflicts = (slot, id, choices) => conflicting(slot, id, choices).length > 0;

function separated(mine) {
    for (const screen of separateProviders) {
        const old = mine[screen.target];
        const spec = isView(old) && registration?.(old);

        if (spec?.point === screen.target) {
            const slot = screenSlot(spec);

            // Only a drawing or a rule chosen since holds it back. A layer gives way to a rule, below.
            if (!isView(mine[slot]) && conflicting(slot, old, mine).every(layerOf)) {
                mine[slot] = old;
            }

            delete mine[screen.target];
        }

        // Even a conflicting pair restored from storage cannot hand its results to the module that chose the rule.
        const [, rule] = screenSlots(screen);

        for (const slot of conflicting(rule, mine[rule], mine)) {
            delete mine[slot];
        }
    }

    return mine;
}

/** The view this person chose for `slot`, or null for the app's own. */
export function viewChoice(slot) {
    const layout = activeLayout();
    const selected = layout && portableView(slot) ? layout.views : own();
    const mine = pairOf(slot) ? separated(layout ? { ...selected } : selected) : selected;

    return Object.hasOwn(mine, slot) && isView(mine[slot]) ? mine[slot] : null;
}

/** All of this person's choices, as a copy. */
const select = (choices, portable) =>
    Object.fromEntries(Object.entries(choices).filter(([slot]) => portableView(slot) === portable));

export function viewChoices() {
    const layout = activeLayout();
    const mine = layout ? { ...select(own(), false), ...layout.views } : own();

    return views(separated(mine));
}

/** Every choice of this person for one screen, also of what is off now: who draws it, what decides, and its layers. */
export function screenChoicesOf(target) {
    const whole = new Set([target, drawingSlot(target), behaviorSlot(target)]);

    return Object.keys(viewChoices()).filter(
        (slot) => whole.has(slot) || layerOf(slot)?.target === target,
    );
}

/**
 * Put `choices` in the place of all of this person's: a whole layout at once, or `{}` for the app's own. With `tab`, what
 * they change holds in this tab only.
 */
export function setViewChoices(choices, { tab = false } = {}) {
    const id = person();

    if (id === undefined) {
        return;
    }

    let local = views(choices);

    if (activeLayout()) {
        editLayout({ views: select(local, true) });
        const rest = select(local, false);

        if (JSON.stringify(rest) === JSON.stringify(select(views(own()), false))) {
            changed();

            return;
        }

        local = { ...select(views(own()), true), ...rest };
    }

    if (tab) {
        refreshViewChoices();
        const slots = Object.keys({ ...own(), ...local });

        keepTabViews(
            Object.fromEntries(slots.map((slot) => [slot, local[slot] ?? null])),
            views(shared()),
        );
        changed();

        return;
    }

    local = settleViews(local, views(shared()));

    // As saved now: another tab can have changed someone's since this one started.
    everyone = { ...everyone, ...saved(), [id]: local };

    try {
        localStorage.setItem(KEY, JSON.stringify(everyone));
        memoryOnly = false;
    } catch {
        // Storage is full or blocked: the choice holds until the page loads again.
        memoryOnly = true;
    }

    changed();
}

/** A new choice wins over another from the same provider only on a screen that requires that separation. */
export function chooseViews(patch, options) {
    const choices = viewChoices();

    for (const [slot, id] of Object.entries(patch)) {
        for (const other of conflicting(slot, id, choices)) {
            delete choices[other];
        }

        choices[slot] = id;
    }

    setViewChoices(choices, options);
}

/** Choose a view for `slot`, or null for the app's own. */
export function setViewChoice(slot, view) {
    chooseViews({ [slot]: view });
}

// Another tab of this browser chose, or another frame of this tab took a look.
addEventListener("storage", ({ key }) => {
    if (key === TAB_LOOK) {
        changed();
    } else if (key === KEY || key === null) {
        everyone = saved();
        memoryOnly = false;
        changed();
    }
});

// ─── App looks ────────────────────────────────────────────────────────────────────

// An app's look (beta 5 design §2.4 rule 5): the views that its modules give, chosen at once. This person's choices
// from before it, and those it made, are kept in this browser by app, so that Undo and Reset put the earlier choices
// back, also after a reload. A look that only this tab has is kept with it (`tab-look.js`): `{ [personId]: { [appKey]: { title, before: { [slot]: id|null }, after: {...} } } }`.
const LOOKS = "pocket.looks";

function savedLooks() {
    try {
        const value = JSON.parse(localStorage.getItem(LOOKS) ?? "null");

        return isRecord(value) ? value : {};
    } catch {
        return {};
    }
}

/** A slot's choice in a look record: a view, or null for the app's own. */
const choiceIn = (value) => (isView(value) ? value : null);

function lookOf(value) {
    if (!isRecord(value) || !isRecord(value.before) || !isRecord(value.after)) {
        return null;
    }

    const slots = Object.keys(value.after);
    const fields = isRecord(value.prefsAfter) ? Object.keys(value.prefsAfter) : [];
    const prefsBefore = isRecord(value.prefsBefore) ? value.prefsBefore : {};

    return {
        title: typeof value.title === "string" ? value.title : "",
        before: Object.fromEntries(slots.map((slot) => [slot, choiceIn(value.before[slot])])),
        after: Object.fromEntries(slots.map((slot) => [slot, choiceIn(value.after[slot])])),
        // The preference fields of its preset (layout, theme, ...), as `theme.js` keeps them.
        prefsBefore: Object.fromEntries(fields.map((field) => [field, prefsBefore[field] ?? null])),
        prefsAfter: Object.fromEntries(fields.map((field) => [field, value.prefsAfter[field]])),
    };
}

/**
 * The looks this person chose, by app key: each with the choices from before it. `tab`: in this tab only, which comes
 * before the same app's look in the whole browser.
 */
export function chosenLooks() {
    const id = person();
    const mine = id !== undefined ? savedLooks()[id] : undefined;
    const read = (looks, tab) =>
        Object.entries(isRecord(looks) ? looks : {})
            .map(([key, value]) => [key, lookOf(value)])
            .filter(([, look]) => look !== null)
            .map(([key, look]) => [key, { ...look, tab }]);

    return Object.fromEntries([...read(mine, false), ...read(tabLooks(), true)]);
}

/** Keep the look of `app` (null drops it), for this tab or the browser: what it chose, and what was chosen before. */
export function keepLook(app, look, { tab = false } = {}) {
    const id = person();

    if (id === undefined) {
        return;
    }

    if (tab) {
        const { [app]: _, ...others } = tabLooks();

        keepTabLooks(look === null ? others : { ...others, [app]: look });

        return;
    }

    const all = savedLooks();
    const mine = { ...(isRecord(all[id]) ? all[id] : {}) };

    if (look === null) {
        delete mine[app];
    } else {
        mine[app] = look;
    }

    try {
        localStorage.setItem(LOOKS, JSON.stringify({ ...all, [id]: mine }));
    } catch {
        // Storage is full or blocked: the look holds, and Reset can only undo it until the page loads again.
    }
}

/** What chooses a look: `layout-choices.js` gives it, as it reads the modules' views (no import: no cycle). */
let lookChooser = null;

export function setLookChooser(choose) {
    lookChooser = choose;
}

/**
 * Choose the look that an app's modules offer (beta 5 design §2.4 rule 5): their views, screens,
 * editor, tool cards, and their `core:layout` preset, with its layout and theme. Choices that the app does not touch
 * stay. Gives `restore`, which puts back the earlier choices and gives false when some of them changed since (those
 * stay), or null when the app offers no look. Appearance → Layout lists the look again, with Reset.
 *
 * It holds in this tab only, as the card's Turn on promises. `browser`: in every tab of this browser, as the other
 * choices of Appearance.
 *
 * @param {string[]} modules The app's members, by module name.
 * @param {{ browser?: boolean }} [options]
 * @returns {(() => boolean) | null}
 */
export function chooseAppLook(modules, { browser = false } = {}) {
    return lookChooser ? lookChooser(modules, !browser) : null;
}
