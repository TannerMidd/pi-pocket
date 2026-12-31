// The only data that travels with a saved layout. Shared by the server and browser. Never copy an
// appearance record, a module's own keyed choices, pane contents or the theme cache onto the wire.
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, fields) =>
    record(value) && Object.keys(value).every((key) => fields.includes(key));
const oneOf =
    (...values) =>
    (value) =>
        values.includes(value);
const flag = (value) => typeof value === "boolean";
const matches = (pattern) => (value) => typeof value === "string" && pattern.test(value);
const slots = ["rail", "topbar", "places", "status", "composer", "reply"];
const contribution = matches(/^ext:[a-z0-9][a-z0-9_-]{0,63}:[a-z0-9][a-z0-9_.:-]{0,63}$/i);
const core = matches(/^core:[a-z0-9][a-z0-9_.:-]{0,63}$/i);
const item = (id) => core(id) || contribution(id);
const items = (ids) => Array.isArray(ids) && ids.length <= 256 && ids.every(item);

// Screen ids and layer ids are stable. Only the host's two known keyed syntaxes are portable:
// a module can use a path, a session number or any private string as a key at its own point.
const point = /^[a-z][a-z0-9_-]{0,63}$|^[a-z0-9][a-z0-9_-]{0,63}\.[a-z0-9][a-z0-9_-]{0,63}$/i;
const screen =
    /^(screen|drawing|behavior|layer):[a-z0-9][a-z0-9_-]{0,63}:(page|panel|sheet):[a-z0-9][a-z0-9_.:-]{0,63}$/i;
const keyed =
    /^(file:[a-z0-9_+-]{1,32}|pocket-transcript\.tool\/(\*|[a-z0-9_][a-z0-9_.:-]{0,127}))$/i;

export function portableView(slot) {
    if (slot.startsWith("layer:")) {
        const [target, id, extra] = slot.split("/");

        return screen.test(target) && contribution(id) && extra === undefined;
    }

    return (
        slot !== "core:composer-editor" &&
        !Object.hasOwn(Object.prototype, slot) &&
        (point.test(slot) || core(slot) || screen.test(slot) || keyed.test(slot))
    );
}

function views(value) {
    return (
        record(value) &&
        Object.keys(value).length <= 512 &&
        Object.entries(value).every(([slot, id]) => portableView(slot) && contribution(id))
    );
}

function layout(value) {
    return (
        only(value, slots) &&
        Object.values(value).every(
            (row) =>
                only(row, ["order", "hidden"]) &&
                (!Object.hasOwn(row, "order") || items(row.order)) &&
                (!Object.hasOwn(row, "hidden") ||
                    (record(row.hidden) &&
                        items(Object.keys(row.hidden)) &&
                        Object.values(row.hidden).every(flag))),
        )
    );
}

// A portable pane is a shape, never a visit. In particular no session, tab, path or draft id.
function split(tree) {
    let leaves = 0;
    let sessions = 0;

    const valid = (node, depth) => {
        if (depth > 7 || !record(node)) {
            return false;
        }

        if (only(node, ["mode"])) {
            return (
                ++leaves <= 8 &&
                (node.mode === "session" ? ++sessions <= 4 : leaves > 1 && node.mode === "reader")
            );
        }

        return (
            only(node, ["axis", "ratio", "first", "second"]) &&
            (node.axis === "row" || node.axis === "column") &&
            Number.isFinite(node.ratio) &&
            node.ratio >= 0.2 &&
            node.ratio <= 0.8 &&
            valid(node.first, depth + 1) &&
            valid(node.second, depth + 1)
        );
    };

    return tree === null || valid(tree, 0);
}

const fields = {
    look: matches(/^[a-z0-9][a-z0-9-]{1,47}$/),
    theme: matches(/^[a-z0-9][a-z0-9-]{1,47}(@light|@dark)?$/),
    text: (value) =>
        typeof value === "number" && value >= 10 && value <= 32 && Number.isInteger(value * 2),
    density: oneOf("comfortable", "compact", "tight"),
    width: oneOf("comfortable", "wide", "full"),
    sidebar: oneOf("open", "rail"),
    sessionTabs: flag,
    sessionDetails: flag,
    tiling: flag,
    peeks: flag,
    group: oneOf("priority", "recent", "folder"),
    sessionsBy: oneOf("workspace", "folder"),
    split,
    layout,
    railPins: items,
    views,
};

export const layoutFields = Object.keys(fields);
export const validLayout = (value) =>
    only(value, layoutFields) && layoutFields.every((key) => fields[key](value[key]));
export const validLayoutName = (value) =>
    typeof value === "string" &&
    value.length <= 32 &&
    value.trim() === value &&
    /^[\p{L}\p{N}][\p{L}\p{M}\p{N} _-]*$/u.test(value);

/** A provider can propose shell views, never a rule, editor, transcript or action handler. */
const presetViews = [
    "workspace",
    "sessions",
    "navigation",
    "topbar",
    "home",
    "work",
    "links",
    "running",
    "subagents",
    "peeks",
];

export function readPreset(value) {
    if (!only(value, ["phone", "wide"]) || Object.keys(value).length === 0) {
        throw new Error("Give a preset for phone, wide or both.");
    }

    for (const rules of Object.values(value)) {
        if (
            !only(rules, layoutFields) ||
            !Object.keys(rules).length ||
            !Object.entries(rules).every(([key, field]) => fields[key](field)) ||
            (rules.views && !only(rules.views, presetViews))
        ) {
            throw new Error("Give portable layout fields and supported shell view ids.");
        }
    }

    return structuredClone(value);
}
