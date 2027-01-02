// Points and services: how modules, the app's own and a person's alike, extend one another by name.
// A point is a place that its module defines (`pocket.definePoint`), and any module contributes to
// (`pocket.contribute`): a `slot` draws 1 contribution, a `list` all of them in order, a `keyed` point 1 for each key.
// A service is an object that a module offers (`pocket.provide`). `extension-ui.js` keeps what each module added, for
// as long as that version runs, and `views.js` draws. This says what is there now, and what fits.
import { CONTROLS, CONTROL_FLOWS, controlSlot } from "./control-tree.js";
import { DEPTH } from "./depth-flags.js";
import { KNOT_POINTS } from "./knot-points.js";
import { readPreset } from "./layout-format.js";
import { checkVersion, contractProblem } from "./screen-contract.js";
import { CORE_SCREENS, LAYER_PLACES, screenAddress, screenInfo } from "./screens.js";

export const MODES = ["slot", "list", "keyed"];
/** A module's name, and a point's own: neither has a dot, so `<module>.<point>` reads only one way. */
const PART = "[A-Za-z0-9][A-Za-z0-9_-]{0,63}";
const POINT = new RegExp(`^${PART}$`);
const FULL = new RegExp(`^(${PART})\\.(${PART})$`);
/** A contribution as saved choices, defaults, `before`, and `after` name it. */
const CONTRIBUTION = new RegExp(`^ext:${PART}:[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$`);
const KEY = /^\S{1,128}$/;
const KEYS_MAX = 32;

// Declare each fixed point once. The host mounts shell views, and Layout lists them first. Smaller
// points can opt in to Layout or follow a larger view. Neither a module nor a contribution sets these flags.
const slot = (title, options) => ({ mode: "slot", title, selectable: true, ...options });
const shell = (title) => slot(title, { shell: true, layout: true });
const list = (title, validate) => ({ mode: "list", title, validate });
const fixed = {
    workspace: shell("Workspace"),
    sessions: shell("Session list"),
    navigation: shell("Navigation"),
    topbar: shell("Top bar"),
    home: shell("Home"),
    conversation: shell("Conversation"),
    message: shell("Messages"),
    turn: shell("Turns"),
    activity: shell("Activity groups"),
    composer: shell("Message box"),
    pip: shell("PiP"),
    assistant: shell("Assistant mode"),
    work: shell("Work bar"),
    links: shell("Linked sessions"),
    running: shell("Running now"),
    subagents: shell("Subagents board"),
    peeks: shell("Peek tiles"),
    [CONTROLS]: slot("Host controls", { runs: true, selectable: false }),
    "core:artifacts": slot("Artifact lists"),
    "core:artifact-viewer": slot("Artifact viewer"),
    "core:artifact-card": slot("Artifact cards"),
    "core:widgets": slot("Widget library"),
    "core:widget-card": slot("Widget cards"),
    "core:widget-panel": slot("Widget controls"),
    "core:navigation-menu": slot("Navigation menus", { layout: true }),
    "core:session-index": slot("Session index", { follows: "sessions", selectable: false }),
    "core:open-file": slot("Open a file", { runs: true, layout: true }),
    "core:background": slot("Background commands"),
    "core:background-status": slot("Background status"),
    "core:schedules": slot("Scheduled messages"),
    "core:schedules-status": slot("Scheduled messages status"),
    "core:webhooks": slot("Webhooks and watches"),
    "core:watch-bar": slot("Pull request watch"),
    "core:composer-editor": slot("Message editor", { layout: true }),
    "core:suggest-mentions": slot("Suggest what @ can mean", { runs: true, layout: true }),
    "core:pip-box": slot("PiP message box", { follows: "pip" }),
    "core:pip-mark": slot("PiP mark in the corner", { follows: "pip" }),
    "core:assistant-home": slot("Assistant home-screen shortcut", {
        runs: true,
        follows: "assistant",
        selectable: false,
    }),
    "core:assistant-setup": slot("Assistant setup"),
    "core:passage": list("Passage actions"),
    "core:layout": {
        ...list(
            "Layout presets",
            ({ draws, runs }) => (!draws && !runs) || "give only data.preset",
        ),
        readData: { preset: readPreset },
    },
    "core:settings": list(
        "Settings rows",
        ({ keys, draws }) =>
            (draws && keys.length > 0 && !keys.includes("*")) ||
            "give a component and name the section in key",
    ),
    "core:message": list(
        "A message's menu",
        ({ draws }) => draws || "a message's row needs a component",
    ),
    "core:pip-strip": list("PiP strips"),
    "core:plan-bar": slot("Plan mode bar"),
    "core:plan-draft": slot("Plan review"),
    "core:goal-bar": slot("Done when bar"),
    "core:context-summary": slot("Context summary"),
    "core:memory": slot("Memory"),
    "core:roster": slot("Group members", { layout: true }),
    // The knot points (`knot-points.js`), only while the depth flag `universalKnots` is on as the page loads.
    ...(DEPTH.universalKnots ? KNOT_POINTS : {}),
};

export const CORE_POINTS = Object.freeze(
    Object.fromEntries(
        Object.entries(fixed).map(([id, spec]) => [id, Object.freeze({ id, ...spec })]),
    ),
);
const titles = (flag) =>
    Object.freeze(
        Object.fromEntries(
            Object.values(CORE_POINTS)
                .filter((spec) => spec[flag])
                .map(({ id, title }) => [id, title]),
        ),
    );

export const VIEW_SLOTS = titles("shell");
export const LAYOUT_VIEWS = Object.freeze({
    ...titles("layout"),
    ...Object.fromEntries(
        Object.entries(CONTROL_FLOWS).map(([key, [title]]) => [controlSlot(key), title]),
    ),
});

export const pointName = (module, id) => `${module}.${id}`;
export const isPointName = (name) =>
    typeof name === "string" && (FULL.test(name) || Object.hasOwn(CORE_POINTS, name));
export const contributionId = (module, id) => `ext:${module}:${id}`;

const isText = (value) => typeof value === "string" && value.trim() !== "";
const optional = (value, is) => value === undefined || is(value);
const isFunction = (value) => typeof value === "function";
const isKey = (key) => typeof key === "string" && KEY.test(key);
/** The keys a contribution is for, as they were checked. An update makes a new spec. */
const checkedKeys = new WeakMap();

export function keysOf(spec) {
    if (!checkedKeys.has(spec)) {
        checkedKeys.set(spec, Object.freeze(spec.key === undefined ? [] : [spec.key].flat()));
    }

    return checkedKeys.get(spec);
}

/**
 * Tool cards alone accept a fallback key. A saved id must still be offered for that very key. Return only exact
 * candidates as choices: applying a module that offers `*` must never write a choice for every tool on the machine.
 */
export function toolCards(entries, key, owner, choice, fallback, failed) {
    const options = entries.filter(({ spec }) => keysOf(spec).includes(key));
    const general = entries.filter(({ spec }) => keysOf(spec).includes("*"));
    const selected = (list, id) =>
        id &&
        list.find(
            ({ record, spec }) =>
                !failed.has(spec) && contributionId(record.module, spec.id) === id,
        );

    const first = (accept) => {
        const fits = ({ record, spec }) => !failed.has(spec) && accept(record);

        return options.find(fits) ?? general.find(fits);
    };

    return {
        options,
        chosen:
            selected(options, choice) ||
            selected(general, fallback) ||
            first((record) => record.tools?.includes(key)),
        standard: first((record) => record === owner && record.shipped),
    };
}

/** Throws, in words for its author, when a definition does not hold. */
export function checkPoint(spec) {
    const refuse = (why) => new Error(`pocket.definePoint ${String(spec.id)}: ${why}`);

    if (typeof spec.id !== "string" || !POINT.test(spec.id)) {
        throw refuse(
            "an id is up to 64 letters, digits, _ and -, without the module's name, which the app adds",
        );
    }

    if (!MODES.includes(spec.mode)) {
        throw refuse(`mode is one of ${MODES.join(", ")}`);
    }

    if (!isText(spec.title)) {
        throw refuse("give it a title");
    }

    if (!optional(spec.validate, isFunction)) {
        throw refuse("validate is a function");
    }

    if (spec.default !== undefined) {
        if (spec.mode !== "slot") {
            throw refuse("only a slot has a default: contribute to the point yourself");
        }

        if (
            !isFunction(spec.default) &&
            !(typeof spec.default === "string" && CONTRIBUTION.test(spec.default))
        ) {
            throw refuse('default is a component, or a contribution such as "ext:<module>:<id>"');
        }
    }
}

/**
 * Throws, in words for its author, when a layer (`pocket.layer`) does not hold. Its screens are exact names, never a
 * pattern: a person can read where it goes. Whether one is there, and takes layers, the screen itself says each time.
 */
export function checkLayer(spec) {
    const refuse = (why) => new Error(`pocket.layer ${String(spec.id)}: ${why}`);

    if (!isText(spec.title)) {
        throw refuse("give it a title");
    }

    if (!isFunction(spec.component)) {
        throw refuse("give it a Preact component, not a rendered node");
    }

    if (
        !Array.isArray(spec.screens) ||
        spec.screens.length === 0 ||
        !spec.screens.every((name) => screenAddress(name))
    ) {
        throw refuse(
            "screens is a list of screens such as screen:core:sheet:find, each by its name",
        );
    }

    if (!LAYER_PLACES.includes(spec.place)) {
        throw refuse(`place is one of ${LAYER_PLACES.join(", ")}`);
    }

    if (spec.contracts !== undefined) {
        const named = Object.entries(Object(spec.contracts));

        if (named.length === 0 || !named.every(([name]) => spec.screens.includes(name))) {
            throw refuse("contracts gives the version for each of its screens that has a contract");
        }

        named.forEach(([, version]) => checkVersion(version));
    }
}

/** Why what is made for `version` of a screen's contract does not fit that screen, or null. The app's own has 1. */
export const versionProblem = (info, version) =>
    contractProblem(
        info.contract ?? (info.target.startsWith("screen:core:") ? info : undefined),
        version,
    );

/** Throws when a contribution can fit no point at all. Its own point says the rest (`createPoints`). */
export function checkContribution(spec) {
    const refuse = (why) => new Error(`pocket.contribute ${String(spec.id)}: ${why}`);

    if (!isText(spec.title)) {
        throw refuse("give it a title");
    }

    // Reject impossible host registrations at setup, even when their page is not open. A module's
    // point, or the exact contract of a screen, can arrive later and is checked by its definition.
    if (
        spec.point === CONTROLS &&
        (typeof spec.key !== "string" ||
            !Object.hasOwn(CONTROL_FLOWS, spec.key) ||
            spec.component !== undefined ||
            spec.data !== undefined ||
            typeof spec.run !== "function")
    ) {
        throw refuse("core:controls needs one known flow key and only a run function");
    }

    const screen = screenAddress(spec.point);
    const rule = screen && (spec.behavior !== undefined || spec.data !== undefined);

    if (
        (Object.hasOwn(VIEW_SLOTS, spec.point) || (screen && !rule)) &&
        !isFunction(spec.component)
    ) {
        throw refuse("give it a Preact component, not a rendered node");
    }

    if (Object.hasOwn(spec, "point") && !screen && !isPointName(spec.point)) {
        throw refuse(
            `choose a point: <module>.<id>, or one of the app's: ${Object.keys(VIEW_SLOTS).join(", ")}`,
        );
    }

    for (const field of ["component", "run"]) {
        if (!optional(spec[field], isFunction)) {
            throw refuse(`${field} is a function`);
        }
    }

    if (!optional(spec.behavior, isFunction)) {
        throw refuse("behavior is a function");
    }

    // Who draws a screen and who decides what it does are 2 choices, so they are 2 contributions.
    if (
        spec.behavior !== undefined &&
        ["component", "run", "data", "key"].some((field) => spec[field] !== undefined)
    ) {
        throw refuse("behavior goes alone: contribute the component apart");
    }

    if (
        spec.component === undefined &&
        spec.run === undefined &&
        spec.data === undefined &&
        spec.behavior === undefined
    ) {
        throw refuse("give it a component, a run function, or data");
    }

    if (spec.contract !== undefined) {
        if (!screenAddress(spec.point) || spec.component === undefined) {
            throw refuse("contract goes with the component of a view of a screen");
        }

        checkVersion(spec.contract);
    }

    const keys = keysOf(spec);

    if (
        (spec.key !== undefined && keys.length === 0) ||
        keys.length > KEYS_MAX ||
        !keys.every(isKey)
    ) {
        throw refuse(
            `key is up to 128 characters with no spaces, or a list of up to ${KEYS_MAX} of them`,
        );
    }

    for (const field of ["before", "after"]) {
        if (!optional(spec[field], (id) => typeof id === "string" && CONTRIBUTION.test(id))) {
            throw refuse(`${field} is a contribution such as "ext:<module>:<id>"`);
        }
    }

    if (spec.before !== undefined && spec.after !== undefined) {
        throw refuse("give before or after, not both");
    }

    try {
        const copy = structuredClone(spec.data);

        // A screen checks a rule lazily. Keep this snapshot so even a getter on the original runs only at registration,
        // never when the person opens the screen or searches.
        if (CORE_SCREENS[spec.point]?.readData || CORE_POINTS[spec.point]?.readData) {
            copies.set(spec, copy);
        }
    } catch {
        throw refuse("data is plain data: give a function as run, and a component as component");
    }
}

/** Each contribution's data as other modules get it: a copy, so that none changes its author's. */
const copies = new WeakMap();

export function dataOf(spec) {
    if (!copies.has(spec)) {
        copies.set(spec, structuredClone(spec.data));
    }

    return copies.get(spec);
}

/** What a screen accepted in place of a component, read once from a copy: a later change by its author does nothing. */
const accepted = new WeakMap();

export const acceptedData = (spec) => accepted.get(spec);

/**
 * A few screens take rules as data. A rule has no component or run. A screen can also require separate providers.
 */
function acceptData(readers, spec) {
    const data = dataOf(spec);
    const names = Object.keys(readers);
    const given = names.filter(
        (name) => typeof data === "object" && data !== null && Object.hasOwn(data, name),
    );

    if (given.length === 0) {
        if (spec.component === undefined) {
            throw new Error(`give it a component, or data.${names.join(" or data.")}`);
        }

        return;
    }

    if (spec.component !== undefined || spec.run !== undefined) {
        throw new Error(
            `data.${given[0]} goes without a component or run: contribute the view separately`,
        );
    }

    const read = Object.create(null);

    for (const name of given) {
        read[name] = readers[name](data[name]);
    }

    accepted.set(spec, Object.freeze(read));
}

/**
 * What the modules' points hold. `records()` gives the modules that run, in the server's order, each with its `module`
 * and what it added: `adds.point`, by id. `added(record, name)` gives what a module contributes to a point.
 * `rejected(record, spec, error)` hears once of each contribution that its point does not take; the others stay.
 */
export function createPoints({ records, record, added, rejected }) {
    /** Whether a contribution fits a definition, worked out once for each version of the two. */
    const verdicts = new WeakMap();
    const screens = new WeakMap();

    // A real registration supplies an implicit slot, not a second route. Only the app can mount
    // it: usePoint cannot give a caller the screen's props or stand in for the host.
    function screen(name, module, kind, id) {
        const owner = module === "core" ? undefined : record(module);
        const source = module === "core" ? CORE_SCREENS[name] : owner?.adds[kind]?.get(id);

        if (!source || owner?.locked) {
            return undefined;
        }

        if (!screens.has(source)) {
            const info = screenInfo(module, kind, id, source);

            if (!info) {
                return undefined;
            }

            const { behavior, readData } = info;
            const spec = slot(source.title ?? id);

            screens.set(source, {
                record: owner,
                spec: Object.freeze({
                    id: name,
                    ...spec,
                    ...(readData && { readData }),
                    ...(behavior && { behavior: true }),
                    screen: info,
                }),
                info,
            });
        }

        return screens.get(source);
    }

    /** The point named `name` (`<module>.<id>`), as `{ record, spec }`: only its own module defines it. */
    function definition(name) {
        if (Object.hasOwn(CORE_POINTS, name)) {
            return { record: undefined, spec: CORE_POINTS[name] };
        }

        const address = screenAddress(name);

        if (address) {
            return screen(...address);
        }

        const [, module, id] = FULL.exec(name) ?? [];
        const owner = module === undefined ? undefined : record(module);
        const spec = owner?.adds.point.get(id);

        return spec && { record: owner, spec };
    }

    function verdict(point, module, spec) {
        if (spec.behavior !== undefined) {
            if (!point.behavior) {
                throw new Error("the point takes no behavior");
            }

            return;
        }

        // A web replacement is a view, never a layer or a rule. Do not promote the
        // default/layer contract or grant it the replacement's additional data.
        const body = point.screen?.replacement;
        const unfit =
            point.screen &&
            (body && spec.contract === body.version
                ? contractProblem(body, spec.contract)
                : versionProblem(point.screen, spec.contract));

        if (unfit) {
            throw new Error(unfit);
        }

        if (point.runs && spec.run === undefined) {
            throw new Error("the point needs a run function");
        }

        if (point.readData) {
            acceptData(point.readData, spec);
        } else if (point.mode !== "list" && !point.runs && spec.component === undefined) {
            throw new Error(`a ${point.mode} point needs a component`);
        }

        if (point.mode === "keyed" && keysOf(spec).length === 0) {
            throw new Error("a keyed point needs a key");
        }

        const said = point.validate?.(
            Object.freeze({
                id: contributionId(module, spec.id),
                module,
                title: spec.title,
                keys: keysOf(spec),
                data: dataOf(spec),
                draws: spec.component !== undefined,
                runs: spec.run !== undefined,
            }),
        );

        if (typeof said?.then === "function") {
            // Consumed too: it can reject later.
            Promise.resolve(said).catch(() => {});

            throw new Error("the point's validate answered with a promise");
        }

        if (said !== undefined && said !== true) {
            throw new Error(typeof said === "string" ? said : "the point does not take it");
        }
    }

    function fits(point, { record: from, spec }) {
        let known = verdicts.get(point);

        if (known === undefined) {
            known = new WeakMap();
            verdicts.set(point, known);
        }

        if (!known.has(spec)) {
            let fit = true;

            try {
                verdict(point, from.module, spec);
            } catch (error) {
                fit = false;
                rejected(from, spec, error);
            }

            known.set(spec, fit);
        }

        return known.get(spec);
    }

    /** What a point takes, `{ record, spec }` each: in the modules' order, then the order added, `before` and `after` last. */
    function entries(name, key) {
        const point = definition(name)?.spec;

        if (point === undefined) {
            return [];
        }

        let list = records()
            .flatMap((from) => added(from, name).map((spec) => ({ record: from, spec })))
            .filter(
                (each) =>
                    fits(point, each) && (key === undefined || keysOf(each.spec).includes(key)),
            );

        for (const each of list.filter(({ spec }) => spec.before ?? spec.after)) {
            const { before, after } = each.spec;
            const rest = list.filter((other) => other !== each);
            const at = rest.findIndex(
                (other) => contributionId(other.record.module, other.spec.id) === (before ?? after),
            );

            if (at !== -1) {
                rest.splice(before === undefined ? at + 1 : at, 0, each);
                list = rest;
            }
        }

        return list;
    }

    /** Whether a contribution to the point `name` is one that the point takes now. */
    function takes(name, from, spec) {
        const point = definition(name)?.spec;

        return point !== undefined && spec.point === name && fits(point, { record: from, spec });
    }

    return { definition, entries, takes };
}

/** How the app runs a point of its own: `extension-ui.js` says, and asks which module does it. */
let runner = () => false;

export function setPointRunner(run) {
    runner = run;
}

/** Ask for one of `CORE_POINTS` with `input`: false when no module does it, and the app then does it itself. */
export const runPoint = (name, input) => runner(name, input);

// ─── Services ────────────────────────────────────────────────────────────────

/** Each service there is now, by module, or `core:<name>` for the app's: `{ owner, service }`. */
const services = new Map();
/** Who hears of a service: `{ owner, name, run }`, until its version goes. */
const listeners = new Set();

function changed(name, before = [...listeners]) {
    for (const listener of before) {
        if (listener.name === name && listeners.has(listener)) {
            try {
                listener.run();
            } catch (error) {
                console.error(`${listener.owner.title}: an onService listener failed`, error);
            }
        }
    }
}

export function checkService(service) {
    if (typeof service !== "object" || service === null) {
        throw new Error("give it an object of what the module offers");
    }
}

/** A module that runs offers `service`, until `withdraw`. */
export function offer(owner, service, bind) {
    services.set(owner.module, { owner, service, bind });
    changed(owner.module);
}

/** A version of a module went: what it offered, and what it listened to. A newer version's stay. */
export function withdraw(owner) {
    if (remove(owner)) {
        changed(owner.module);
    }
}

function remove(owner) {
    for (const listener of listeners) {
        if (listener.owner === owner) {
            listeners.delete(listener);
        }
    }

    if (services.get(owner.module)?.owner === owner) {
        return services.delete(owner.module);
    }

    return false;
}

/** Replace a whole set before anyone can call back. New listeners hear changes through their setup queue. */
export function replaceServices(previous, next) {
    const names = new Set();

    for (const owner of previous) {
        if (remove(owner)) {
            names.add(owner.module);
        }
    }

    for (const owner of next) {
        if (owner.service !== undefined) {
            services.set(owner.module, { owner, service: owner.service });
            names.add(owner.module);
        }
    }

    const before = [...listeners];

    return () => {
        for (const name of names) {
            changed(name, before);
        }
    };
}

/** Only core can bind a service to the lifetime of the module that asked for it. */
export function serviceOf(name, lifetime) {
    const entry = services.get(name);

    return lifetime && entry?.bind ? entry.bind(lifetime) : entry?.service;
}

/** Hear when a service comes, changes, or goes. Returns how to stop. */
export function onService(owner, name, run) {
    const listener = { owner, name, run };

    listeners.add(listener);

    return () => listeners.delete(listener);
}

/** The app's own parts offer modules a service, `core:<name>`: no module's file can have that name. */
export function provideCore(name, service, bind) {
    checkService(service);

    const owner = { module: `core:${name}`, title: "Pi Pocket" };

    offer(owner, service, bind);

    return () => withdraw(owner);
}
