// A dock has one selection, including the two positions saved before plugins drew them. The loader supplies its
// existing registrations and verified item names. Never infer an installed name from a module id or from a spec.

/** The patch for a registered panel. Keep the old layout keys, including the Files tab when another panel opens. */
export function panelPatch(module, id, name) {
    const browserOpen = name === "core:browser";
    const filesOpen = name === "core:files";

    return { browserOpen, filesOpen, extPanel: browserOpen || filesOpen ? null : { module, id } };
}

/** The requested panel in the existing module table. An unloaded product cannot be replaced by a lookalike. */
export function panelTarget(state, modules, itemId) {
    const saved = state.browserOpen ? "core:browser" : state.filesOpen ? "core:files" : null;

    if (!saved) {
        return state.extPanel;
    }

    for (const record of modules.values()) {
        for (const spec of record.adds.panel.values()) {
            if (itemId(record, spec) === saved) {
                return { module: record.module, id: spec.id };
            }
        }
    }

    return null;
}

/** Reject malformed fields while adding or updating a spec, not while the shell is drawing. */
export function checkDock(kind, spec) {
    const fields = {
        panel: ["button", "place", "available", "news"],
        topbar: ["button", "place", "available", "news"],
        launcher: ["available", "getLabel", "getHint", "runKey"],
        menu: ["available", "getHint"],
        composerButton: ["button", "available", "pressed"],
        rail: [
            "available",
            "getTitle",
            "getHint",
            "getBadge",
            "current",
            "pressed",
            "lit",
            "news",
            "alert",
            "press",
            "pins",
            "shows",
        ],
        place: ["available", "getBadge", "pressed", "news"],
    };
    const name = `pocket.${kind} ${spec.id}`;

    for (const key of fields[kind] ?? []) {
        if (spec[key] !== undefined && typeof spec[key] !== "function") {
            throw new Error(`${name}: ${key} is a function`);
        }
    }

    if (kind === "panel" && spec.frame !== undefined && spec.frame !== "own") {
        throw new Error(`${name}: use frame: "own" to draw the panel's frame`);
    }

    if (kind === "rail" && ![undefined, "tools", "activity", "navigation"].includes(spec.group)) {
        throw new Error(`${name}: group is "tools", "activity" or "navigation"`);
    }

    for (const key of { rail: ["label"], place: ["newsLabel"] }[kind] ?? []) {
        if (spec[key] !== undefined && typeof spec[key] !== "string") {
            throw new Error(`${name}: ${key} is text`);
        }
    }

    if (
        ["menu", "rail", "place"].includes(kind) &&
        spec.keepMenu !== undefined &&
        typeof spec.keepMenu !== "boolean"
    ) {
        throw new Error(`${name}: keepMenu is true or false`);
    }

    if (kind !== "launcher") {
        return;
    }

    if (spec.overPage !== undefined && typeof spec.overPage !== "boolean") {
        throw new Error(`${name}: overPage is true or false`);
    }

    if (spec.keyLabel !== undefined && typeof spec.keyLabel !== "string") {
        throw new Error(`${name}: keyLabel is text`);
    }

    if (spec.listed !== undefined && typeof spec.listed !== "boolean") {
        throw new Error(`${name}: listed is true or false`);
    }

    if (spec.slash !== undefined) {
        const slash = { ...spec.slash };

        if (
            typeof slash.name !== "string" ||
            !/^[a-z][\w-]{0,63}$/.test(slash.name) ||
            typeof slash.description !== "string" ||
            !slash.description.trim() ||
            (slash.args !== undefined && typeof slash.args !== "string") ||
            typeof slash.run !== "function"
        ) {
            throw new Error(`${name}: slash needs a command name, description and run function`);
        }

        // No getters, module-supplied flags or overrides of the composer's own command fields.
        const { name: command, description, args, run } = slash;

        spec.slash = Object.freeze({ name: command, description, args, run });
    }
}

// These functions run outside a component boundary. A key hint, for example, can ask for the same launcher rows
// that are being collected now. Refuse recursion and wrong types, and never put arbitrary values in the shell.
const reading = new Set();

export function dockValue(read, fallback, given) {
    if (typeof read !== "function" || reading.has(read)) {
        return fallback;
    }

    reading.add(read);

    try {
        const value = read(given);

        return typeof value === typeof fallback ? value : fallback;
    } catch {
        return fallback;
    } finally {
        reading.delete(read);
    }
}

export const dockAvailable = (spec) =>
    spec?.available === undefined || dockValue(spec.available, false);

/** The launcher is also the source of local slash commands. A typed command must not survive its registration. */
export function launcherAction(record, spec, name, activate) {
    const current = () =>
        !record.gone && record.adds.launcher.get(spec.id) === spec && dockAvailable(spec);
    const { slash } = spec;

    return {
        key: `action:${name}`,
        id: name,
        module: record.title,
        keys: spec.keys,
        label: dockValue(spec.getLabel, spec.label),
        keyLabel: spec.keyLabel,
        hint: dockValue(spec.getHint, ""),
        overPage: spec.overPage === true,
        listed: spec.listed !== false,
        run: () => current() && activate(record, spec),
        runKey:
            spec.runKey && (() => current() && activate(record, { id: spec.id, run: spec.runKey })),
        slash: slash && {
            ...slash,
            run(arg) {
                if (!current()) {
                    throw new Error(`/${slash.name} is no longer available.`);
                }

                return slash.run(arg);
            },
        },
    };
}

/** Keep all existing commands and templates. Among duplicate local commands use installed ones, then server order. */
export function launcherCommands(items, taken) {
    const result = [];

    for (const installed of [true, false]) {
        for (const { id, slash } of items) {
            if (!slash || id.startsWith("core:") !== installed || taken.has(slash.name)) {
                continue;
            }

            result.push(slash);
            taken.add(slash.name);
        }
    }

    return result;
}
