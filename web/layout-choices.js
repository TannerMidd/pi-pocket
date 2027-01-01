// Appearance → Layout and the owner's in-chat choice use the same views and Undo. Nothing here opens a sheet.
import { childViewSlots, chosenViews, screenChoices } from "./extension-ui.js";
import { layoutItems, move, setShown, SLOTS } from "./slots.js";
import { store } from "./store.js";
import { layoutScope } from "./layout-profiles.js";
import { prefs, setPrefs } from "./theme.js";
import {
    chooseViews,
    chosenLooks,
    conflicts,
    keepLook,
    refreshViewChoices,
    rivals,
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
export function changeLayout(run, only) {
    refresh();
    // The same slots before and after: a chosen view leaves the list with its choice, and Undo must still know it.
    const slots = only ?? allViews();
    const before = arrangement(slots);

    run();
    const after = arrangement(slots);

    if (same(before, after)) {
        return null;
    }

    last = { before, after };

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
function restoreViews({ before, after }) {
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
        setViewChoices({ ...viewChoices(), ...restored });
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

        setPrefs({ layout, railPins, split });
        restoreViews(last);
    }

    last = null;
}

// ─── App looks ────────────────────────────────────────────────────────────────────

/**
 * The apps whose modules run in this tab, each with its members: an app's key where the server names it (`entry.app`),
 * else a module is an app of 1. In the server's order.
 */
function appsHere() {
    const apps = new Map();

    for (const entry of store.state.server?.ui ?? []) {
        // What ships with the app is the app's own look, not another one to choose.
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

/** What an app's look chooses: the first usable view of each place that its members give, and their names. */
function lookViews(modules) {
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

    return { views, parts: [...new Set(parts)] };
}

/**
 * The looks that this tab can choose (Appearance): each app with views, the parts its look takes, whether it is this
 * person's choice in this browser now (`chosen`), and its views' disclosures (`reviews`).
 */
export function appLooks() {
    const kept = chosenLooks();

    return [...appsHere().values()]
        .map((app) => {
            const { views, parts } = lookViews(app.modules);
            const reviews = Object.entries(views).flatMap(
                ([slot, id]) => viewOptions(slot).find((option) => option.id === id)?.review ?? [],
            );

            return { ...app, views, parts, reviews, chosen: Object.hasOwn(kept, app.key) };
        })
        .filter(({ parts, chosen }) => parts.length > 0 || chosen);
}

/**
 * Choose an app's look in this tab (the card's Turn on, after its trial passed, or Appearance): the views of all its
 * members. Choices that the look does not touch stay. Gives its Undo, or null when nothing changed. Undo and
 * `resetAppLook` put back the earlier choices of the slots that are still as the look left them.
 */
export function chooseAppLook(app) {
    const key = typeof app === "string" ? app : app.key;
    const found = appsHere().get(key);
    const modules = found?.modules ?? (typeof app === "object" ? app.modules : []);

    refreshViewChoices();
    const { views } = lookViews(modules ?? []);
    const choices = viewChoices();
    const slots = [
        ...new Set(Object.keys(views).flatMap((slot) => [slot, ...rivals(slot, choices)])),
    ];

    if (slots.length === 0) {
        return null;
    }

    const choice = changeLayout(() => chooseViews(views), slots);

    if (!choice) {
        return null;
    }

    const earlier = chosenLooks()[key];

    // A look chosen again keeps the choices from before the first time: Reset goes back there.
    keepLook(key, {
        title: found?.title ?? app.title ?? key,
        before: { ...choice.before.views, ...earlier?.before },
        after: { ...earlier?.after, ...choice.after.views },
    });

    return () => {
        if (choice.after.person !== store.state.me?.id || choice.after.scope !== layoutScope()) {
            return false;
        }

        refreshViewChoices();

        if (last === choice) {
            last = null;
        }

        const fresh = restoreViews(choice);

        keepLook(key, earlier ?? null);

        return fresh;
    };
}

/**
 * Put back this person's choices from before the look of `key`, in the slots that are still as the look left them: a
 * view chosen since stays. Gives whether every slot went back.
 */
export function resetAppLook(key) {
    const look = chosenLooks()[key];

    if (!look) {
        return false;
    }

    refreshViewChoices();
    const fresh = restoreViews({ before: { views: look.before }, after: { views: look.after } });

    keepLook(key, null);

    return fresh;
}
