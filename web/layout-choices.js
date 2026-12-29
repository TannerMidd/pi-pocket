// Appearance → Layout and the owner's in-chat choice use the same views and Undo. Nothing here opens a sheet.
import { childViewSlots } from "./extension-ui.js";
import { layoutItems, move, setShown, SLOTS } from "./slots.js";
import { store } from "./store.js";
import { prefs, setPrefs } from "./theme.js";
import { refreshViewChoices, setViewChoices, viewChoice, viewChoices } from "./view-choices.js";
import { LAYOUT_VIEWS, VIEW_SLOTS, viewOptions } from "./views.js";

/** Layout lists the shell. A request for one module also takes its first usable view of each child slot and tool key. */
export function moduleLayouts(requested) {
    const modules = new Map();
    const slots = requested ? { ...VIEW_SLOTS, ...childViewSlots(requested) } : LAYOUT_VIEWS;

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
function arrangement(slots = Object.keys(LAYOUT_VIEWS)) {
    const { layout, railPins } = prefs();
    const views = Object.fromEntries(slots.map((id) => [id, viewChoice(id)]));

    return { person: store.state.me?.id, views, layout, railPins };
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
export function changeLayout(run, slots) {
    refresh();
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
export function setLayoutViews(views) {
    const choices = viewChoices();

    for (const slot of Object.keys(LAYOUT_VIEWS)) {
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

    const choice = changeLayout(
        () => setViewChoices({ ...viewChoices(), ...layout.views }),
        Object.keys(layout.views),
    );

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
        const { layout, railPins } = last.before;

        setPrefs({ layout, railPins });
        restoreViews(last);
    }

    last = null;
}
