// The look of an app that the owner approved on its card applies only in the tab that tapped (beta 5 design §2.4 rule 5).
// What it chose lies here, over the choices that the whole browser shares (`view-choices.js`, `theme.js`), and stays
// through a reload of this tab: `{ [personId]: { views, fields, rows, looks } }`. A choice the person makes by hand
// takes its place and is the browser's, as always.
import { store } from "./store-state.js";
import { knownFromPage } from "./view-cache.js";

export const TAB_LOOK = "pocket.tabLook";

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const same = (one, other) => JSON.stringify(one ?? null) === JSON.stringify(other ?? null);

function saved() {
    try {
        const value = JSON.parse(sessionStorage.getItem(TAB_LOOK) ?? "null");

        return isRecord(value) ? value : {};
    } catch {
        return {};
    }
}

let everyone = saved();

// The panes of this tab are frames: they share its storage.
addEventListener("storage", ({ key }) => {
    if (key === TAB_LOOK || key === null) {
        everyone = saved();
    }
});

const person = () => (store.state.me === undefined ? knownFromPage()?.user.id : store.state.me?.id);

/** 1 part of this person's look in this tab: `views`, `fields`, `rows` (of `layout`, by slot), or `looks`. */
function part(name) {
    const id = person();
    const mine = id !== undefined && Object.hasOwn(everyone, id) ? everyone[id] : null;

    return isRecord(mine?.[name]) ? mine[name] : {};
}

function keep(name, value) {
    const id = person();

    if (id === undefined || same(part(name), value)) {
        return;
    }

    everyone = { ...everyone, [id]: { ...everyone[id], [name]: value } };

    try {
        sessionStorage.setItem(TAB_LOOK, JSON.stringify(everyone));
    } catch {
        // Storage is full or blocked: the look holds until the page loads again.
    }
}

/** Keep each of `next` that is not as `shared` has it, and drop the others. */
function keepOver(name, next, shared) {
    const value = { ...part(name) };

    for (const key of Object.keys(next)) {
        if (same(next[key], shared[key])) {
            delete value[key];
        } else {
            value[key] = next[key] ?? null;
        }
    }

    keep(name, value);
}

/**
 * The person chose `next` by hand. What differs from this tab's look replaces it. What is still the look's stays in this
 * tab: give back `next` with the browser's own value there.
 */
function settle(name, next, shared) {
    const value = { ...part(name) };
    const rest = { ...next };

    for (const key of Object.keys(value)) {
        if (!same(next[key], value[key])) {
            delete value[key];
        } else if (shared[key] === undefined) {
            delete rest[key];
        } else {
            rest[key] = shared[key];
        }
    }

    keep(name, value);

    return rest;
}

// ─── Views ────────────────────────────────────────────────────────────────────────

/** `shared` with this tab's views over it: null for the app's own. */
export function withTabViews(shared) {
    const views = part("views");

    return Object.keys(views).length > 0 ? { ...shared, ...views } : shared;
}

export const keepTabViews = (next, shared) => keepOver("views", next, shared);
export const settleViews = (next, shared) => settle("views", next, shared);

// ─── Appearance ───────────────────────────────────────────────────────────────────

/** `shared`, an appearance, with this tab's fields and rows of `layout` over it. */
export function withTabPrefs(shared) {
    const rows = part("rows");

    return {
        ...shared,
        ...part("fields"),
        ...(Object.keys(rows).length > 0 ? { layout: { ...shared.layout, ...rows } } : {}),
    };
}

export const hasTabPrefs = () =>
    Object.keys(part("fields")).length > 0 || Object.keys(part("rows")).length > 0;

export function keepTabPrefs({ layout, ...fields }, shared) {
    keepOver("fields", fields, shared);

    if (layout !== undefined) {
        const slots = Object.keys({ ...shared.layout, ...part("rows"), ...layout });

        keepOver(
            "rows",
            Object.fromEntries(slots.map((slot) => [slot, layout[slot] ?? {}])),
            Object.fromEntries(slots.map((slot) => [slot, shared.layout?.[slot] ?? {}])),
        );
    }
}

export function settlePrefs(patch, shared) {
    const rest = { ...patch };
    const fields = { ...part("fields") };

    for (const key of Object.keys(fields)) {
        if (!Object.hasOwn(patch, key)) {
            continue;
        }

        if (same(patch[key], fields[key])) {
            delete rest[key];
        } else {
            delete fields[key];
        }
    }

    keep("fields", fields);

    if (Object.hasOwn(patch, "layout")) {
        rest.layout = settle("rows", patch.layout ?? {}, shared.layout ?? {});
    }

    return rest;
}

// ─── Records for Undo and Reset ───────────────────────────────────────────────────

/** The looks approved in this tab, by app key (`keepLook`). */
export const tabLooks = () => part("looks");
export const keepTabLooks = (looks) => keep("looks", looks);
