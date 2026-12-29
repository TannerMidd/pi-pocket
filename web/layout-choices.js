// Appearance → Layout and the owner's in-chat choice use the same views and Undo. Nothing here opens a sheet.
import { store } from "./store.js";
import { prefs, setPrefs } from "./theme.js";
import { refreshViewChoices, setViewChoices, viewChoice, viewChoices } from "./view-choices.js";
import { VIEW_SLOTS, viewOptions } from "./views.js";

/** Each extension's layout, including those with just one part. The first view of each part is its default. */
export function moduleLayouts() {
    const modules = new Map();

    for (const [slot, label] of Object.entries(VIEW_SLOTS)) {
        for (const option of viewOptions(slot)) {
            const whole = modules.get(option.module) ?? {
                title: option.moduleTitle,
                views: {},
                parts: [],
            };

            if (whole.views[slot] === undefined) {
                whole.views[slot] = option.id;
                whole.parts.push(label);
            }

            modules.set(option.module, whole);
        }
    }

    return modules;
}

/** This person's layout as it stands: who draws each part, what the parts hold, and the rail's pins. */
function arrangement() {
    const { layout, railPins } = prefs();
    const views = Object.fromEntries(Object.keys(VIEW_SLOTS).map((id) => [id, viewChoice(id)]));

    return { person: store.state.me?.id, views, layout, railPins };
}

const same = (one, other) => JSON.stringify(one) === JSON.stringify(other);
let last = null;

/** Undo holds only while the layout is as that change left it: it never takes back what came later, from elsewhere. */
export const undoable = () => last !== null && same(last.after, arrangement());

/** Read what another tab saved since, so a change and its Undo start from there. */
function refresh() {
    refreshViewChoices();
    setPrefs({});
}

/** The sheet can undo the latest change. A notice can undo only the change it announced. */
export function changeLayout(run) {
    refresh();
    const before = arrangement();

    run();
    const after = arrangement();

    if (same(before, after)) {
        return null;
    }

    last = { before, after };

    return last;
}

/** A whole layout changes only its own parts, not the viewers chosen for file types. */
export function setLayoutViews(views) {
    const choices = viewChoices();

    for (const slot of Object.keys(VIEW_SLOTS)) {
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
    const views = viewChoices();
    let fresh = true;

    for (const slot of Object.keys(VIEW_SLOTS)) {
        if (before.views[slot] !== after.views[slot]) {
            if (viewChoice(slot) === after.views[slot]) {
                views[slot] = before.views[slot];
            } else {
                fresh = false;
            }
        }
    }

    setLayoutViews(views);

    return fresh;
}

/** The module supplies only its own parts. A later manual choice of a different part must survive its Undo. */
export function chooseModuleViews(module) {
    const layout = moduleLayouts().get(module);

    if (!layout) {
        return null;
    }

    const choice = changeLayout(() => setLayoutViews({ ...viewChoices(), ...layout.views }));

    if (!choice) {
        return null;
    }

    return () => {
        if (choice.after.person !== store.state.me?.id) {
            return false;
        }

        refreshViewChoices();

        if (last === choice) {
            last = null;
        }

        return restoreViews(choice);
    };
}

export function undoLayout() {
    refresh();

    if (undoable()) {
        const { layout, railPins } = last.before;

        setPrefs({ layout, railPins });
        restoreViews(last);
    }

    last = null;
}
