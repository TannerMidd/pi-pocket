// Appearance → Layout and the owner's in-chat choice use the same views and Undo. Nothing here opens a sheet.
import { childViewSlots, chosenViews, layoutPresets, screenChoices } from "./extension-ui.js";
import { layoutItems, move, setShown, SLOTS } from "./slots.js";
import { store } from "./store.js";
import { layoutFields } from "./layout-format.js";
import { layoutScope, layoutSize } from "./layout-profiles.js";
import { prefs, setPrefs } from "./theme.js";
import {
    chooseViews,
    chosenLooks,
    conflicts,
    keepLook,
    refreshViewChoices,
    rivals,
    setLookChooser,
    setViewChoices,
    viewChoice,
    viewChoices,
} from "./view-choices.js";
import { LAYOUT_VIEWS, viewOptions } from "./views.js";

/** Layout lists the shell. A request for one module also takes its first usable view of each child slot and tool key. */
export function moduleLayouts(requested) {
    const modules = new Map();
    const slots = requested ? childViewSlots(requested) : LAYOUT_VIEWS;

    for (const [slot, label] of Object.entries(slots)) {
        for (const option of viewOptions(slot)) {
            if (requested && (option.module !== requested || option.failed)) {
                continue;
            }

            const whole = modules.get(option.module) ?? {
                title: option.moduleTitle,
                views: {},
                parts: [],
            };

            // Where a single provider may give a rule OR a drawing, take its first usable one as before.
            if (whole.views[slot] === undefined && !conflicts(slot, option.id, whole.views)) {
                whole.views[slot] = option.id;
                whole.parts.push(label);
            }

            modules.set(option.module, whole);
        }
    }

    return modules;
}

/** What Layout lists after the app's own parts: the screens with another view, and the smaller views in use. */
export const moreViews = () => ({ ...screenChoices(), ...chosenViews() });

const allViews = () => Object.keys({ ...LAYOUT_VIEWS, ...moreViews() });

/** This person's layout as it stands: who draws each part, what the parts hold, and the rail's pins. */
function arrangement(slots) {
    const { layout, railPins, split } = prefs();
    const views = Object.fromEntries(slots.map((id) => [id, viewChoice(id)]));

    return { person: store.state.me?.id, scope: layoutScope(), views, layout, railPins, split };
}

const same = (one, other) => JSON.stringify(one) === JSON.stringify(other);
let last = null;

/** Undo holds only while the layout is as that change left it: it never takes back what came later, from elsewhere. */
export const undoable = () =>
    last !== null && same(last.after, arrangement(Object.keys(last.after.views)));

/** Read what another tab saved since, so a change and its Undo start from there. */
function refresh() {
    refreshViewChoices();
    setPrefs({});
}

/** The sheet can undo the latest change. A notice can undo only the change it announced. */
export function changeLayout(run, only, tab = false) {
    refresh();
    // The same slots before and after: a chosen view leaves the list with its choice, and Undo must still know it.
    const slots = only ?? allViews();
    const before = arrangement(slots);

    run();
    const after = arrangement(slots);

    if (same(before, after)) {
        return null;
    }

    last = { before, after, tab };

    return last;
}

/** A whole layout changes only its own parts, not the viewers chosen for file types. */
export function setLayoutViews(views, resetMore = false) {
    const choices = viewChoices();

    for (const slot of resetMore ? allViews() : Object.keys(LAYOUT_VIEWS)) {
        if (views[slot]) {
            choices[slot] = views[slot];
        } else {
            delete choices[slot];
        }
    }

    setViewChoices(choices);
}

/** Restore only the views this choice changed, never a view chosen since or a file viewer. */
function restoreViews({ before, after, tab }) {
    const restored = {};
    let fresh = true;

    for (const slot of Object.keys(before.views)) {
        if (before.views[slot] !== after.views[slot]) {
            if (viewChoice(slot) === after.views[slot]) {
                restored[slot] = before.views[slot];
            } else {
                fresh = false;
            }
        }
    }

    const next = { ...viewChoices(), ...restored };

    for (const [slot, id] of Object.entries(restored)) {
        if (conflicts(slot, id, next)) {
            // A newer choice of the other kind must not be displaced by Undo.
            delete restored[slot];
            fresh = false;
        }
    }

    if (Object.keys(restored).length > 0) {
        setViewChoices({ ...viewChoices(), ...restored }, { tab });
    }

    return fresh;
}

/** The module supplies only its own parts. A later manual choice of a different part must survive its Undo. */
export function chooseModuleViews(module) {
    const layout = moduleLayouts(module).get(module);

    if (!layout) {
        return null;
    }

    // What the choice puts away on the same screen is part of it, so Undo gives that back too.
    refreshViewChoices();
    const choices = viewChoices();
    const slots = Object.keys(layout.views).flatMap((slot) => [slot, ...rivals(slot, choices)]);
    const choice = changeLayout(() => chooseViews(layout.views), [...new Set(slots)]);

    if (!choice) {
        return null;
    }

    return () => {
        if (choice.after.person !== store.state.me?.id || choice.after.scope !== layoutScope()) {
            return false;
        }

        refreshViewChoices();

        if (last === choice) {
            last = null;
        }

        return restoreViews(choice);
    };
}

/** The same switches and single steps that Layout offers, only for an item that is available here. */
export function changeLayoutItem({ slot, id, action }) {
    const choice = changeLayout(() => {
        const row =
            Object.hasOwn(SLOTS, slot) && layoutItems(slot).find(({ item }) => item.id === id);

        if (!row || row.item.fixed) {
            return;
        }

        if (action === "show" || action === "hide") {
            const show = action === "show";

            if (!row.item.required && row.hidden === show) {
                setShown(slot, id, show);
            }
        } else if (action === "earlier" || action === "later") {
            move(slot, id, action === "earlier" ? -1 : 1);
        }
    });

    // A later change in Appearance can have its own Undo by the time this notice is tapped.
    return choice && (() => last === choice && undoLayout());
}

export function undoLayout() {
    refresh();

    if (undoable()) {
        const { layout, railPins, split } = last.before;

        setPrefs({ layout, railPins, split }, { tab: last.tab });
        restoreViews(last);
    }

    last = null;
}

// ─── App looks ────────────────────────────────────────────────────────────────────

/**
 * The apps whose modules run in this tab, each with its members: an app's key where the server names it (`entry.app`),
 * else a module is an app of 1. In the server's order. What ships with Pi Pocket is its own look, not another one.
 */
function appsHere() {
    const apps = new Map();

    for (const entry of store.state.server?.ui ?? []) {
        if (entry.shipped === true) {
            continue;
        }

        const key = typeof entry.app?.key === "string" ? entry.app.key : entry.module;
        const title = typeof entry.app?.title === "string" ? entry.app.title : entry.title;
        const app = apps.get(key) ?? { key, title, modules: [] };

        app.modules.push(entry.module);
        apps.set(key, app);
    }

    return apps;
}

/** The key under which the look of `modules` is kept: their app's, else the module, else the members together. */
function lookKey(modules) {
    const apps = [...appsHere().values()];
    const app = apps.find((each) => modules.every((module) => each.modules.includes(module)));

    if (app && app.modules.length === modules.length) {
        return app;
    }

    const titles = modules.map(
        (module) =>
            store.state.server?.ui?.find((entry) => entry.module === module)?.title ?? module,
    );

    return { key: [...modules].sort().join("+"), title: titles.join(" + "), modules };
}

/** The preference fields of a `core:layout` preset that a look sets, apart from its views. */
const PRESET_PREFS = layoutFields.filter((field) => field !== "views");

/**
 * What the look of `modules` chooses: the first usable view of each place that its members give (views, screens, the
 * editor, tool cards), then the views, the layout and the theme of their `core:layout` preset for this window's size.
 * `prefs` holds only the preference fields that it changes. `parts` names them for Appearance.
 */
function lookOf(modules) {
    const views = {};
    const parts = [];

    for (const module of modules) {
        const layout = moduleLayouts(module).get(module);

        for (const [slot, id] of Object.entries(layout?.views ?? {})) {
            if (views[slot] === undefined && !conflicts(slot, id, views)) {
                views[slot] = id;
            }
        }

        parts.push(...(layout?.parts ?? []));
    }

    const preset = layoutPresets(layoutSize()).find((each) => modules.includes(each.module));
    const patch = {};

    if (preset) {
        const usable = (slot, id) =>
            viewOptions(slot).some((option) => option.id === id && !option.failed);

        for (const [slot, id] of Object.entries(preset.values.views ?? {})) {
            if (id !== null && views[slot] === undefined && usable(slot, id)) {
                views[slot] = id;
            }
        }

        const now = prefs();

        for (const field of PRESET_PREFS) {
            if (preset.values[field] === undefined) {
                continue;
            }

            // The person's own switches and order of items beat a preset's, as in Appearance → Layout.
            const value =
                field === "layout"
                    ? Object.fromEntries(
                          Object.entries({ ...now.layout, ...preset.values.layout }).map(
                              ([slot, row]) => [
                                  slot,
                                  now.layout?.[slot] && preset.values.layout[slot]
                                      ? {
                                            ...preset.values.layout[slot],
                                            ...now.layout[slot],
                                            hidden: {
                                                ...preset.values.layout[slot].hidden,
                                                ...now.layout[slot].hidden,
                                            },
                                        }
                                      : row,
                              ],
                          ),
                      )
                    : preset.values[field];

            if (!same(value, now[field])) {
                patch[field] = value;
            }
        }

        parts.push(preset.title);
    }

    return { views, prefs: patch, parts: [...new Set(parts)] };
}

/** The preference fields `fields` as they are now. */
const prefsNow = (fields) =>
    Object.fromEntries(fields.map((field) => [field, prefs()[field] ?? null]));

/** Put back the preference fields that are still as `after` left them. Gives whether all of them were. */
function restorePrefs(before = {}, after = {}, tab = false) {
    const now = prefs();
    const patch = {};
    let fresh = true;

    for (const field of Object.keys(after)) {
        if (field === "layout") {
            // By slot: a change of another bar by hand does not keep what the look did to this one.
            const layout = { ...now.layout };

            for (const slot of Object.keys({ ...before.layout, ...after.layout })) {
                const [was, then] = [before.layout?.[slot], after.layout?.[slot]];

                if (same(was, then)) {
                    continue;
                }

                if (!same(layout[slot], then)) {
                    fresh = false;
                } else if (was === undefined) {
                    delete layout[slot];
                } else {
                    layout[slot] = was;
                }
            }

            patch.layout = layout;
        } else if (same(now[field] ?? null, after[field])) {
            patch[field] = before[field] ?? undefined;
        } else {
            fresh = false;
        }
    }

    if (Object.keys(patch).length > 0) {
        setPrefs(patch, { tab });
    }

    return fresh;
}

/**
 * The looks that this tab can choose (Appearance): each app with a look, the parts it takes, whether it is this
 * person's choice in this browser now (`chosen`), and its views' disclosures (`reviews`). A look chosen for an app that
 * is not here as such (its members, say) is listed too, for its Reset.
 */
export function appLooks() {
    const kept = chosenLooks();
    const here = [...appsHere().values()].map((app) => {
        const { views, parts } = lookOf(app.modules);
        const reviews = Object.entries(views).flatMap(
            ([slot, id]) => viewOptions(slot).find((option) => option.id === id)?.review ?? [],
        );

        return { ...app, parts, reviews, chosen: Object.hasOwn(kept, app.key) };
    });
    const others = Object.entries(kept)
        .filter(([key]) => !here.some((app) => app.key === key))
        .map(([key, look]) => ({
            key,
            title: look.title || key,
            modules: [],
            parts: [],
            reviews: [],
            chosen: true,
        }));

    return [...here.filter(({ parts, chosen }) => parts.length > 0 || chosen), ...others];
}

/**
 * Choose the look that `modules` (the members of 1 app) offer, in this tab only (`tab`: the card's Turn on, after
 * its trial passed) or in this browser (Appearance): their views, screens, editor, tool cards, and their `core:layout` preset (its views, layout
 * and theme). Choices that the look does not touch stay. Gives `restore`, which puts back the earlier choices and gives
 * false when some of them changed since (those stay), or null when the app offers no look. `resetAppLook` does the same
 * later, also after a reload.
 */
function chooseLook(modules, tab) {
    const members = Array.isArray(modules)
        ? modules.filter((each) => typeof each === "string")
        : [];
    const app = lookKey(members);

    refreshViewChoices();
    setPrefs({});
    const look = lookOf(members);
    const choices = viewChoices();
    const slots = [
        ...new Set(Object.keys(look.views).flatMap((slot) => [slot, ...rivals(slot, choices)])),
    ];
    const fields = Object.keys(look.prefs);

    if (slots.length === 0 && fields.length === 0) {
        return null;
    }

    const prefsBefore = prefsNow(fields);
    const choice = changeLayout(
        () => {
            chooseViews(look.views, { tab });

            if (fields.length > 0) {
                setPrefs(look.prefs, { tab });
            }
        },
        slots,
        tab,
    );

    if (!choice) {
        // Already this look: nothing to put back.
        return () => true;
    }

    const prefsAfter = prefsNow(fields);
    const kept = chosenLooks()[app.key];
    const earlier = kept?.tab === tab ? kept : undefined;

    // A look chosen again keeps the choices from before the first time: Reset goes back there.
    const record = {
        title: app.title,
        before: { ...choice.before.views, ...earlier?.before },
        after: { ...earlier?.after, ...choice.after.views },
        prefsBefore: { ...prefsBefore, ...earlier?.prefsBefore },
        prefsAfter: { ...earlier?.prefsAfter, ...prefsAfter },
    };

    keepLook(app.key, record, { tab });

    return () => {
        if (choice.after.person !== store.state.me?.id || choice.after.scope !== layoutScope()) {
            return false;
        }

        refreshViewChoices();
        setPrefs({});

        if (last === choice) {
            last = null;
        }

        const views = restoreViews(choice);
        const rest = restorePrefs(prefsBefore, prefsAfter, tab);

        keepLook(app.key, earlier ?? null, { tab });

        return views && rest;
    };
}

setLookChooser(chooseLook);

/**
 * Put back this person's choices from before the look of `key`, where they are still as the look left them: a choice
 * made since stays. Gives whether every one went back.
 */
export function resetAppLook(key) {
    const look = chosenLooks()[key];

    if (!look) {
        return false;
    }

    refreshViewChoices();
    setPrefs({});
    const { tab } = look;
    const views = restoreViews({
        before: { views: look.before },
        after: { views: look.after },
        tab,
    });
    const rest = restorePrefs(look.prefsBefore, look.prefsAfter, tab);

    keepLook(key, null, { tab });

    return views && rest;
}
