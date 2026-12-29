// Which view a person chose for each part of the app (`views.js`), in this browser: `{ [slot]: "ext:<module>:<id>" }`.
// No entry is the app's own view. A choice stays while its extension is off or fails, so it is back when that is.
// Imports only the store's state and the page's: `views.js` and the extensions' host read it.
import { store } from "./store-state.js";
import { knownFromPage } from "./view-cache.js";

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

const own = () => {
    const id = person();
    const mine = id !== undefined && Object.hasOwn(everyone, id) ? everyone[id] : null;

    return isRecord(mine) ? mine : {};
};

const changed = () => store.set((state) => ({ extensionsRev: state.extensionsRev + 1 }));

/** The view this person chose for `slot`, or null for the app's own. */
export function viewChoice(slot) {
    const mine = own();

    return Object.hasOwn(mine, slot) && isView(mine[slot]) ? mine[slot] : null;
}

/** All of this person's choices, as a copy. */
export const viewChoices = () => views(own());

/** Put `choices` in the place of all of this person's: a whole layout at once, or `{}` for the app's own. */
export function setViewChoices(choices) {
    const id = person();

    if (id === undefined) {
        return;
    }

    // As saved now: another tab can have changed someone's since this one started.
    everyone = { ...everyone, ...saved(), [id]: views(choices) };

    try {
        localStorage.setItem(KEY, JSON.stringify(everyone));
        memoryOnly = false;
    } catch {
        // Storage is full or blocked: the choice holds until the page loads again.
        memoryOnly = true;
    }

    changed();
}

/** Choose a view for `slot`, or null for the app's own. */
export function setViewChoice(slot, view) {
    const { [slot]: _, ...others } = own();

    setViewChoices(view === null ? others : { ...others, [slot]: view });
}

// Another tab of this browser chose.
addEventListener("storage", ({ key }) => {
    if (key === KEY || key === null) {
        everyone = saved();
        memoryOnly = false;
        changed();
    }
});
