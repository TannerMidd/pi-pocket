// A view replaces one drawing. Unlike the ordered items of slots.js, only the person's choice can replace it.
// The app's own places are below; a module's point (`points.js`) draws the same way, by its full name. When the person
// chose nothing, the place's named default draws, and without it what the place itself gives.
// extension-ui.js owns registrations and their lifetimes. It supplies the lookup so that core views need not import it.
import { createContext, h } from "preact";
import { useContext, useLayoutEffect, useMemo, useReducer, useState } from "preact/hooks";
import { CORE_POINTS } from "./points.js";
import { viewChoice } from "./view-choices.js";

export const VIEW_SLOTS = Object.freeze({
    workspace: "Workspace",
    sessions: "Session list",
    navigation: "Navigation",
    topbar: "Top bar",
    home: "Home",
    conversation: "Conversation",
    message: "Messages",
    turn: "Turns",
    activity: "Activity groups",
    composer: "Message box",
    pip: "PiP",
    assistant: "Assistant mode",
    work: "Work bar",
    links: "Linked sessions",
    running: "Running now",
    subagents: "Subagents board",
    peeks: "Peek tiles",
});

// Independent menu and action choices use the same picker, but keep their own point validation.
const choices = Object.values(CORE_POINTS).filter(
    (point) => point.id === "core:navigation-menu" || (point.runs && point.selectable),
);

export const LAYOUT_VIEWS = Object.freeze({
    ...VIEW_SLOTS,
    ...Object.fromEntries(choices.map(({ id, title }) => [id, title])),
});

let source;
const failed = new WeakSet();
/** The views being drawn around a component, innermost first: `{ scope, spec, up }`. */
const Drawing = createContext(null);
/** How deep a view may draw its own place: a tree's rows do, and one that never ends must. */
const NESTED = 32;

export function setViewSource(next) {
    source = next;
}

/**
 * Available choices, including a view that failed. A new registration gets another try. The place's default is none of
 * them: no choice at all gives it.
 */
export function viewOptions(slot) {
    const keyed = source?.keyed?.(slot, failed);
    const usual = (keyed ? keyed.standard : source?.standard(slot))?.spec;

    return (keyed?.options ?? source?.list(slot) ?? [])
        .filter(({ spec }) => spec !== usual)
        .map(({ id, spec, pocket }) => ({
            id,
            title: spec.title,
            module: pocket.module,
            moduleTitle: pocket.title,
            failed: failed.has(spec),
        }));
}

/**
 * Places that go with another one: whoever the person chose there draws this one too, when it has a view for it.
 * Without one, the place's default stays.
 */
const GOES_WITH = Object.freeze({
    "core:session-index": "sessions",
    "core:pip-box": "pip",
    "core:pip-mark": "pip",
    "core:assistant-home": "assistant",
});

function active(slot) {
    const keyed = source?.keyed?.(slot, failed);

    if (keyed) {
        return keyed.chosen ?? null;
    }

    const id = viewChoice(slot);
    const view = id && source?.find(id);

    if (view && view.point === slot && !failed.has(view.spec)) {
        return view;
    }

    const lead = Object.hasOwn(GOES_WITH, slot) ? active(GOES_WITH[slot]) : null;
    const own = ({ pocket, spec }) => pocket.module === lead.pocket.module && !failed.has(spec);

    return (lead && source.list(slot).find(own)) || null;
}

/** A place's default from a module, unless it failed: the source knows which one that is. */
function standard(slot) {
    const keyed = source?.keyed?.(slot, failed);
    const view = keyed ? keyed.standard : source?.standard(slot);

    return view && !failed.has(view.spec) ? view : null;
}

export const hasView = (slot) => {
    const choice = active(slot);

    return choice !== null && choice.spec !== standard(slot)?.spec;
};

export const viewKey = (slot) => (active(slot) ?? standard(slot))?.key ?? "";

/** A keyed point can give the same drawing to `usePoint`, never the model or parts of a core mount. */
export const viewId = (slot) => (active(slot) ?? standard(slot))?.id;

/** Read the effective contribution's metadata, for places with an opt-in layout contract. */
export const viewData = (slot) => (active(slot) ?? standard(slot))?.spec.data;

/**
 * Each mount gets stable, zero-prop components. They draw with the latest core callbacks, without exposing those
 * callbacks or private props. Count mounted parts, not calls: a view can move a part, or draw it in a child that
 * updates independently. Check after the commit, when both the old and new positions have settled.
 */
function composition() {
    const instances = new Map();
    const scope = { mounted: false, pending: false, parts: {} };

    function conflict(names, name) {
        if (names.has(name)) {
            return `Render ${name} only once`;
        }

        if (names.has("BuiltIn") || (name === "BuiltIn" && names.size)) {
            return "Render BuiltIn or individual parts, not both";
        }

        const { required = [], exclusive = [] } = scope.data;

        for (const group of [...required, ...exclusive]) {
            if (Array.isArray(group) && group.includes(name) && group.some((n) => names.has(n))) {
                return `Render only one of: ${group.join(", ")}`;
            }
        }

        return null;
    }

    function check() {
        if (scope.pending) {
            return;
        }

        scope.pending = true;
        queueMicrotask(() => {
            scope.pending = false;

            if (!scope.mounted) {
                return;
            }

            const names = new Set();

            for (const { name } of instances.values()) {
                const error = conflict(names, name);

                if (error) {
                    scope.fail(new Error(error));

                    return;
                }

                names.add(name);
            }

            for (const group of scope.data.required ?? []) {
                const options = [group].flat();

                if (!names.has("BuiltIn") && !options.some((name) => names.has(name))) {
                    scope.fail(new Error(`Render parts.${options.join(" or parts.")} or BuiltIn`));

                    return;
                }
            }

            // A move where the old position disappeared after the new one began to draw.
            for (const [retry, part] of instances) {
                if (part.waiting) {
                    part.waiting = false;
                    retry();
                }
            }
        });
    }

    const drawing = (name) => (name === "BuiltIn" ? scope.original : scope.data.parts?.[name]);

    /**
     * After each draw, every part draws again, also one that the view kept in a memo: it can read what changed. Only
     * those in `steady` wait for a new function, so a long list stays cheap (`describe` in `renderView`).
     */
    function refresh() {
        for (const [retry, each] of instances) {
            const draw = drawing(each.name);
            const same = draw === each.draw && scope.data.steady?.[each.name] === draw;

            if (!each.waiting && !same && each.at !== scope.at) {
                retry();
            }
        }
    }

    function part(name) {
        return function Part() {
            const current = useContext(Drawing);
            const [, retry] = useReducer((n) => n + 1, 0);

            // A retained part cannot restart a core screen in another view or after this mount goes.
            // It can be inside another place that its own view draws.
            let around = current;

            while (around && around.scope !== scope) {
                around = around.up;
            }

            if (!around) {
                return null;
            }

            // Reserve a place before drawing a real part. Never mount two editors, even for one commit.
            if (!instances.has(retry)) {
                const names = new Set(Array.from(instances.values(), (item) => item.name));

                instances.set(retry, { name, waiting: conflict(names, name) !== null });
            }

            useLayoutEffect(() => {
                check();

                return () => {
                    instances.delete(retry);
                    check();
                };
            }, []);

            if (instances.get(retry).waiting) {
                return null;
            }

            const draw = drawing(name);

            Object.assign(instances.get(retry), { draw, at: scope.at });

            return draw?.();
        };
    }

    return Object.assign(scope, { check, part, refresh, BuiltIn: part("BuiltIn") });
}

/** Whether this draws inside a view of `point`: what the view goes around must not go through the point again. */
export function useInside(point) {
    let around = useContext(Drawing);

    while (around && around.point !== point) {
        around = around.up;
    }

    return around !== null;
}

/** Between the extension error boundary and the provider, including the optional custom-only frame. */
function Provided({ view, original, describe, wrap, stands, broken }) {
    const { spec, pocket } = view;
    const up = useContext(Drawing);
    const scope = useMemo(composition, []);
    const [problem, fail] = useState(null);
    const data = describe();
    const model = data.model ?? {};
    // A retained action follows new handlers for this target only. A switch away and back also retires it.
    const target = useMemo(() => ({}), [model.conversationId, model.activeId, model.id, model.key]);
    const parts = {};
    const actions = {};
    // The same object for this mount's life: a new one would draw every place inside this one again, at each draw.
    const here = useMemo(() => ({ scope, spec, up, point: view.point }), [scope, spec, up]);

    // `at`: this draw, so a part that drew with it does not draw twice.
    Object.assign(scope, { original, data, fail, target, at: {} });
    useLayoutEffect(() => {
        scope.mounted = true;

        return () => {
            scope.mounted = false;
        };
    }, []);
    useLayoutEffect(scope.check);
    useLayoutEffect(scope.refresh);

    if (problem) {
        throw problem;
    }

    let nested = 0;

    for (let around = up; around; around = around.up) {
        nested += around.spec === spec ? 1 : 0;
    }

    if (nested >= NESTED) {
        const error = new Error("It draws itself without end. Render BuiltIn for the default");

        // Before the throw: what still waits to draw in this pass then draws the default.
        broken(error);

        throw error;
    }

    for (const name of Object.keys(data.parts ?? {})) {
        parts[name] = scope.parts[name] ??= scope.part(name);
    }

    for (const [name, run] of Object.entries(data.actions ?? {})) {
        if (typeof run !== "function") {
            continue;
        }

        actions[name] = (...args) => {
            if (scope.mounted && scope.target === target && stands()) {
                scope.data.actions?.[name]?.(...args);
            }
        };
    }

    // Only opt-in readers and editors return data. A normal action can return a private value accidentally.
    // The adapter checks permissions again before it resolves. Also retire a result if the mount or view changed.
    for (const name of Object.keys(data.results ?? {})) {
        const current = () => scope.mounted && scope.target === target && stands();

        actions[name] = async (...args) => {
            if (!current()) {
                return;
            }

            try {
                const value = await scope.data.results?.[name]?.(...args);

                return current() ? value : undefined;
            } catch (error) {
                if (current()) {
                    throw new Error(error.message);
                }
            }
        };
    }

    // A module's point gives its props as they are; the app's places give a model, actions, and parts.
    const given = data.props ?? {
        model: Object.freeze(model),
        actions: Object.freeze(actions),
        parts: Object.freeze(parts),
    };
    const node = h(view.component, {
        ...given,
        pocket,
        slot: view.point,
        BuiltIn: scope.BuiltIn,
    });

    return h(Drawing.Provider, { value: here }, wrap ? wrap(node) : node);
}

/** One view in its place, `original` when it fails. `find` says which view stands there now. */
function place(Boundary, view, find, original, describe, wrap) {
    const stands = () => find()?.spec === view.spec;

    const broken = (error) => {
        if (stands()) {
            failed.add(view.spec);
            source.failed(view, error);
        }
    };

    return h(
        Boundary,
        {
            key: view.key,
            name: `pocket.contribute ${view.id} (${view.point})`,
            recover: original,
            onError: broken,
        },
        h(Provided, { view, original, describe, wrap, stands, broken }),
    );
}

/**
 * List drawings used inside a core view. Keep the component and its module private, and the parts local to each
 * actual mount. A retained entry cannot draw or run after a change of provider, version, or tool ownership.
 */
const contributions = new WeakMap();

export function listViews(point, tool) {
    return (source?.drawings?.(point, tool) ?? [])
        .filter(({ spec }) => !failed.has(spec))
        .map(({ id, key, data, ownsTool }) => {
            const entry = Object.freeze({ id, key, data, ownsTool });

            contributions.set(entry, () =>
                source
                    .drawings(point, tool)
                    .find(
                        (view) =>
                            view.key === key &&
                            view.ownsTool === ownsTool &&
                            !failed.has(view.spec),
                    ),
            );

            return entry;
        });
}

export function renderContribution(entry, original, describe) {
    const find = contributions.get(entry);
    const view = find?.();

    return view ? place(source.Guard, view, find, original, describe) : original();
}

/** The same guarded default as BuiltIn for an individual part, never the surrounding override. */
export function renderDefault(slot, original, describe) {
    const base = standard(slot);

    if (!base) {
        return original();
    }

    // A keyed card draws inside a step, not around a whole screen. Guard the default too.
    const boundary = slot.includes("/") ? source.Guard : source.Boundary;

    return place(boundary, base, () => standard(slot), original, describe);
}

/**
 * What shows in a place: the view this person chose, else the place's default from a module, else `original()`. A
 * failure goes one step down. With neither, there is no wrapper and no cost for the public model.
 *
 * `describe` gives `model`, `actions` and `parts`. A long list also gives its rows' parts as `steady`: each one keeps
 * its function for as long as the row shows the same, so the others do not draw as one grows.
 */
export function renderView(slot, original, describe, wrap) {
    const chosen = active(slot);
    const usual = () => renderDefault(slot, original, describe);

    return chosen && chosen.spec !== standard(slot)?.spec
        ? place(source.Guard, chosen, () => active(slot), usual, describe, wrap)
        : usual();
}
