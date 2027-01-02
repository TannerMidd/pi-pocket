// A browser follows one private layout per window size, or none. Following overlays the person's
// original choices, never writes over them. An edit stays in this tab until an explicit Save.
import { api } from "./api-client.js";
import { layoutFields, validLayout, validLayoutName } from "./layout-format.js";
import { inPane } from "./pane-context.js";
import { personStorage } from "./person-storage.js";
import { store } from "./store-state.js";
import { WIDE } from "./wide.js";

const sizeOf = () => (WIDE.matches ? "wide" : "phone");
const saved = (item) =>
    item &&
    typeof item.id === "string" &&
    validLayoutName(item.name) &&
    Number.isSafeInteger(item.revision) &&
    validLayout(item.values);

// Reset and Undo can insert view ids in a different order. Only the order of arrays matters.
function same(a, b) {
    if (a === b) {
        return true;
    }

    if (
        !a ||
        !b ||
        typeof a !== "object" ||
        typeof b !== "object" ||
        Array.isArray(a) !== Array.isArray(b)
    ) {
        return false;
    }

    const keys = Object.keys(a);

    return (
        keys.length === Object.keys(b).length &&
        keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
    );
}

let person;
let size;
let base;
let draft;
let preview;
let undo;
let catalog;
let error;
let problem;
let busy = false;
let read = 0;
let scope = 0;
let update;

// Restore the authenticated selection before view-access.js checks it. Do not revoke a legitimate
// local grant merely because the user's original browser layout chose a different provider.
let observeLayout;

store.subscribe((state) => observeLayout?.(state));

const key = () => `layout.${size}`;
const draftKey = (mode = size) => `pocket.layoutDraft.${person}.${mode}`;
const latest = () => catalog?.items.find((item) => item.id === base?.id);
const signedIn = () => person && person === store.state.me?.id;

/** The scope changes on a switch or a new remote revision, even if two layouts look identical. */
export const layoutScope = () => scope;
/** The size of layout this window uses: "wide" or "phone". */
export const layoutSize = sizeOf;
export const activeLayout = () =>
    signedIn() ? (preview?.values ?? draft ?? base?.values) : undefined;

export function layoutStatus() {
    const stale = draft && catalog && latest()?.revision !== base.revision;

    return {
        size,
        base,
        preview,
        dirty: Boolean(draft),
        stale,
        canUndo: !preview && !draft && undo?.revision === base?.revision && Boolean(undo),
        items: catalog?.items ?? [],
        busy,
        error: error || problem,
        available: Boolean(catalog),
    };
}

function keepDraft() {
    // A split's documents share sessionStorage. Never adopt or clear the outer tab's draft.
    if (inPane) {
        return;
    }

    try {
        if (draft) {
            sessionStorage.setItem(draftKey(), JSON.stringify({ base, draft }));
        } else {
            sessionStorage.removeItem(draftKey());
        }
    } catch {
        problem = "This tab cannot keep a draft through reload.";
    }
}

function restore(accountChanged = false) {
    const hadLayout = base || draft || preview;

    readSelection();

    // Phone and wide have separate profile drafts, but share one browser-only layout. A resize
    // between two unselected sizes must not invalidate Undo for that layout.
    if (accountChanged || hadLayout || base) {
        scope++;
    }
}

function readSelection() {
    base = draft = preview = undo = problem = undefined;

    if (!signedIn()) {
        return;
    }

    try {
        const local = JSON.parse(personStorage.get(key(), person));

        if (saved(local)) {
            base = local;
        }

        const pending = !inPane && JSON.parse(sessionStorage.getItem(draftKey()));

        if (saved(pending?.base) && validLayout(pending.draft)) {
            ({ base, draft } = pending);
        }
    } catch {
        problem = "Could not read this tab’s layout.";
    }
}

function follow(item) {
    scope++;
    base = item;
    undo = draft = error = problem = undefined;
    keepDraft();

    if (!personStorage.set(key(), item ? JSON.stringify(item) : null, person)) {
        problem = "This choice lasts until reload.";
    }
}

/** Call only after the person confirmed dropping a draft, or when no draft exists. */
export function chooseLayout(id) {
    if (!signedIn() || busy) {
        return;
    }

    preview = undefined;
    follow(catalog?.items.find((item) => item.id === id));
    update();
}

/** A reviewed proposal is temporary. It owns no storage, and never follows the provider's future edits. */
export function previewLayout(proposal) {
    if (signedIn() && !busy) {
        preview = proposal;
        scope++;
        update();
    }
}

/** Capture only portable fields; all other choices still use their own browser stores. */
export function editLayout(patch) {
    const values = activeLayout();

    if (!values) {
        return patch;
    }

    const rest = { ...patch };
    const next = { ...values };
    let edited = false;

    for (const key of layoutFields) {
        if (Object.hasOwn(rest, key)) {
            edited ||= !same(values[key], rest[key]);
            next[key] = rest[key];
            delete rest[key];
        }
    }

    if (edited) {
        if (preview) {
            preview = { ...preview, values: next };
        } else {
            draft = same(next, base.values) ? undefined : next;
            keepDraft();

            if (!draft && catalog && latest()?.revision !== base.revision) {
                // A local Undo can put away the last edit after another device saved. Wait for the
                // current gesture to finish before switching versions, as we would for a new fetch.
                queueMicrotask(() => {
                    reconcile();
                    update();
                });
            }
        }
    }

    return rest;
}

function receive(data) {
    if (
        !signedIn() ||
        person !== data.person ||
        !data.items?.every(saved) ||
        !Number.isSafeInteger(data.revision)
    ) {
        throw new Error("Cannot read saved layouts. Reload Pi Pocket.");
    }

    if (!catalog || data.revision >= catalog.revision) {
        catalog = data;
    }
}

function reconcile() {
    if (catalog && base && !draft && !busy && latest()?.revision !== base.revision) {
        const item = latest();

        follow(item);

        if (!item) {
            problem = "Layout removed elsewhere. Using this browser’s choices.";
        }
    }
}

export async function refreshLayouts() {
    if (!signedIn()) {
        return;
    }

    const serial = ++read;

    try {
        const data = await api("layouts");

        if (serial !== read) {
            return;
        }

        receive(data);
        error = undefined;
        reconcile();
    } catch {
        if (serial !== read) {
            return;
        }

        error = "Saved layouts unavailable. Changes stay here.";
    }

    update();
}

/** The user's explicit save, removal or undo. The server compares the profile revision in the same
 * turn as the write. No automatic retries, even after a lost response. */
export async function saveLayout(action, name, values) {
    if (!signedIn() || busy) {
        return false;
    }

    const previous = action === "create" ? undefined : base;
    const next = action === "remove" ? null : action === "undo" ? undo?.values : values;
    const request = {
        person,
        id: previous?.id ?? null,
        revision: previous?.revision ?? null,
        name: previous?.name ?? name,
        values: next,
    };

    if (!validLayoutName(request.name)) {
        error =
            "Use up to 32 letters, numbers, spaces, underscores or hyphens. Start with a letter or number.";
        update();

        return false;
    }

    if ((action !== "create" && !previous) || (next !== null && !validLayout(next))) {
        error = "These choices cannot be saved. Check the layout or use this browser only.";
        update();

        return false;
    }

    const start = scope;
    // Even a first Save as from the shared browser layout selects a profile for one size only.
    const target = size;
    const sent = activeLayout();

    busy = true;
    update();

    try {
        const data = await api("layouts", request, { method: "PUT" });

        receive(data);

        if (start === scope && target === size && activeLayout() === sent) {
            preview = undefined;
            follow(data.items.find((item) => item.id === data.changed));

            if (action === "update") {
                undo = { revision: base.revision, values: previous.values };
            }
        }

        return true;
    } catch (failure) {
        if (signedIn() && person === request.person) {
            error =
                failure.status === 0
                    ? "Offline. Your changes stay here. Save again when connected."
                    : failure.message;

            if (failure.status === 409) {
                void refreshLayouts();
            }
        }

        return false;
    } finally {
        busy = false;
        reconcile();
        update();
    }
}

/** Called once from startTheme. Never fetch other people's lists, or load a cached profile before authentication. */
export function startLayouts(redraw) {
    update = redraw;
    let stream;
    let connection;
    let revision;
    let opened = false;
    let stopped = false;

    function observe(state) {
        const id = stopped ? undefined : state.me?.id;
        const accountChanged = person !== id;
        const changed = accountChanged || size !== sizeOf();
        const opening = state.sheet?.type === "appearance";
        const refresh =
            changed ||
            stream !== state.streamId ||
            (connection === "closed" && state.connection === "open") ||
            revision !== state.layoutRevision ||
            (opening && !opened);

        opened = opening;
        stream = state.streamId;
        connection = state.connection;
        revision = state.layoutRevision;

        if (changed) {
            if (accountChanged) {
                read++;
                catalog = error = undefined;
            }

            person = id;
            size = sizeOf();
            restore(accountChanged);
            reconcile();
            update();
        }

        if (preview && !preview.ready()) {
            preview = undefined;
            scope++;
            update();
        }

        if (refresh && (base || opening)) {
            void refreshLayouts();
        }
    }

    observeLayout = observe;
    WIDE.addEventListener("change", () => observe(store.state));
    addEventListener("storage", (event) => {
        if (
            signedIn() &&
            !draft &&
            !preview &&
            !busy &&
            event.key === `pocket.person.${encodeURIComponent(person)}:${key()}`
        ) {
            restore();
            update();
            void refreshLayouts();
        }
    });
    addEventListener("pocket:signedOut", () => {
        stopped = true;

        if (inPane) {
            observe(store.state);

            return;
        }

        try {
            for (const mode of ["wide", "phone"]) {
                sessionStorage.removeItem(draftKey(mode));
            }
        } finally {
            observe(store.state);
        }
    });
    observe(store.state);
}
