// A view replaces one drawing. Unlike the ordered items of slots.js, only the person's choice can replace it.
// extension-ui.js owns registrations and their lifetimes. It supplies the lookup so that core views need not import it.
import { createContext, h } from "preact";
import { useContext, useLayoutEffect, useMemo, useReducer, useState } from "preact/hooks";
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
});

let source;
const failed = new WeakSet();
const Drawing = createContext(null);

export function setViewSource(next) {
    source = next;
}

/** Available choices, including a view that failed. A new registration gets another try. */
export function viewOptions(slot) {
    return (source?.list(slot) ?? []).map(({ id, spec, pocket }) => ({
        id,
        title: spec.title,
        module: pocket.module,
        moduleTitle: pocket.title,
        failed: failed.has(spec),
    }));
}

function active(slot) {
    const id = viewChoice(slot);
    const view = id && source?.find(id);

    return view && view.spec.slot === slot && !failed.has(view.spec) ? view : null;
}

export const hasView = (slot) => active(slot) !== null;
export const viewKey = (slot) => active(slot)?.key ?? "";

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

    function part(name) {
        return function Part() {
            const current = useContext(Drawing);
            const [, retry] = useReducer((n) => n + 1, 0);

            // A retained part cannot restart a core screen in another view or after this mount goes.
            if (current?.scope !== scope) {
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

            return name === "BuiltIn" ? scope.original() : scope.data.parts?.[name]?.();
        };
    }

    return Object.assign(scope, { check, part, BuiltIn: part("BuiltIn") });
}

/** Between the extension error boundary and the provider, including the optional custom-only frame. */
function Provided({ view, original, describe, wrap }) {
    const { spec, pocket } = view;
    const scope = useMemo(composition, []);
    const [problem, fail] = useState(null);
    const data = describe();
    const model = data.model ?? {};
    // A retained action follows new handlers for this target only. A switch away and back also retires it.
    const target = useMemo(() => ({}), [model.conversationId, model.activeId, model.id, model.key]);
    const parts = {};
    const actions = {};

    Object.assign(scope, { original, data, fail, target });
    useLayoutEffect(() => {
        scope.mounted = true;

        return () => {
            scope.mounted = false;
        };
    }, []);
    useLayoutEffect(scope.check);

    if (problem) {
        throw problem;
    }

    for (const name of Object.keys(data.parts ?? {})) {
        parts[name] = scope.parts[name] ??= scope.part(name);
    }

    for (const [name, run] of Object.entries(data.actions ?? {})) {
        if (typeof run !== "function") {
            continue;
        }

        actions[name] = (...args) => {
            if (scope.mounted && scope.target === target && active(spec.slot)?.spec === spec) {
                scope.data.actions?.[name]?.(...args);
            }
        };
    }

    const node = h(spec.component, {
        pocket,
        slot: spec.slot,
        BuiltIn: scope.BuiltIn,
        model: Object.freeze(model),
        actions: Object.freeze(actions),
        parts: Object.freeze(parts),
    });

    return h(Drawing.Provider, { value: { scope } }, wrap ? wrap(node) : node);
}

/** No choice, not ready, or failed: no wrapper and no cost for the public model on the built-in path. */
export function renderView(slot, original, describe, wrap) {
    const view = active(slot);

    if (!view) {
        return original();
    }

    const fail = (error) => {
        if (active(slot)?.spec === view.spec) {
            failed.add(view.spec);
            source.failed(view, error);
        }
    };

    return h(
        source.Guard,
        {
            key: view.key,
            name: `pocket.view ${view.id} (${slot})`,
            recover: original,
            onError: fail,
        },
        h(Provided, { view, original, describe, wrap }),
    );
}
